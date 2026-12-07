// charts: a `chart` tool the model can call with any numbers it has, inline,
// in a CSV, TSV or JSON file, or from MCP queries or URLs the chart re-runs
// on a timer (a live chart). It returns a short numeric summary to the model and draws
// the chart under the call's row: a braille line chart or sparkline rows in
// the terminal, sparkline rows on desktop, VS Code and mobile (a card there).
// A system prompt section has the model chart unasked when a chart helps.
// A tool.check hook puts a live chart, or a file Read would ask about, to a
// person whenever a rule or the mode would allow the call outright, and
// denies a file chart whose path leads outside the working directories to a
// file Read does not allow, naming that file for the model's next call.
//
// The chart lives in $.state, one value per call keyed by tool_use_id, for
// the session only. A row with no value (a resumed session) draws as usual.
// A live chart's timer writes its value again on every poll, which redraws
// the row. The live charts still polling are kept in $.state too: a reload
// stops the old module's timers, and session.start starts them again. An
// appending live chart keeps every poll's raw points there as well, keyed
// like its chart, and compacts them only to draw.
import { atom, memberOf, read, update } from 'claude-code'
import type { Elements, EngineInterface, Register, RenderElement, SessionMessage, Timer, ToolCallArgs, ToolCheckResult } from 'claude-code'

import type { LiveEntry, StoredChart } from '../types'
import { chooseStyle, compactChart, deniedText, drawnLine, footnote, headline, loadChart, resultText, strayReason, undrawableReason } from './chart'
import { parseChartInput } from './input'
import type { ChartRequest } from './input'
import { renderBrailleChart } from './lib/braille'
import { TITLE_MAX, UNIT_MAX } from './lib/data'
import { seriesHex } from './lib/palette'
import { sparklineRows } from './lib/spark'
import { stripControls, stripName } from './lib/text'
import { MINUTE, SECOND, clockLabel } from './lib/time'
import { ChartError, describeError, toChartError } from './lib/types'
import { GateRefusal, WEB_FETCH, appendLive, bufferOf, clip, describeLive, pollLive, sessionRules, webFetchCheck } from './live'
import type { LiveIo } from './live'
import {
  INPUT_SCHEMA,
  LIVE_CHARTS_MAX,
  LIVE_FAILURES_MAX,
  LIVE_FETCH_TIMEOUT_MS,
  PROMPT_SECTION,
  PROMPT_SECTION_ID,
  SPARK_MAX_ROWS,
  STOP_COMMAND,
  TOOL,
  TOOL_DESCRIPTION,
} from './spec'

/** Braille frame rows on the terminal, and the width bounds of a chart around the viewport's. */
export const BRAILLE_ROWS = 12
export const MIN_COLUMNS = 40
export const MAX_COLUMNS = 120
/** Characters a live chart's stored reason (its footnote's failure or stop) keeps. */
export const REASON_MAX = 300

// Change the tag when StoredChart's fields change: it declines what an
// earlier version stored, which outlives a reload.
const charts = atom({ plugin: 'charts', key: 'charts' } as const, null, { shape: 'chart-2' })
// The live charts still polling, oldest first. The same rule for its tag.
const live = atom({ plugin: 'charts', key: 'live' } as const, [], { shape: 'live-2' })
// An appending live chart's points from every poll so far, keyed like charts. The same rule for its tag.
const buffers = atom({ plugin: 'charts', key: 'buffers' } as const, null, { shape: 'buffer-1' })

/** The chart's width in cells: the viewport less the row's indent, 40 to 120; 80 assumed before a width is measured. */
export function chartColumns(viewportColumns: number | undefined): number {
  const width = typeof viewportColumns === 'number' && Number.isFinite(viewportColumns) ? viewportColumns : 80
  return Math.min(MAX_COLUMNS, Math.max(MIN_COLUMNS, Math.floor(width) - 6))
}

/** A reason as a live chart's footnote keeps it: one line, controls dropped, at most REASON_MAX characters. */
export function storedReason(text: string): string {
  return clip(stripControls(text).replace(/\s+/g, ' ').trim(), REASON_MAX)
}

/** One Text per series: name, sparkline in the series' color, last value, range. Every surface has Box and Text. */
function sparkBody(els: Pick<Elements['terminal'], 'Box' | 'Text'>, chart: StoredChart, columns: number): RenderElement {
  const { Box, Text } = els
  const layout = sparklineRows(chart, columns, SPARK_MAX_ROWS)
  return (
    <Box flexDirection="column">
      {layout.rows.map(r => (
        <Text wrap="truncate-end">
          <Text dimColor>{r.name.padEnd(layout.nameWidth)}</Text>
          {' '}
          <Text color={seriesHex(r.slot)}>{r.spark}</Text>
          {` ${r.last.padStart(layout.lastWidth)}`}
          {layout.rangeWidth > 0 && <Text dimColor>{`  ${r.range}`}</Text>}
        </Text>
      ))}
    </Box>
  )
}

// Module values start over at a reload, which also stops the old timers.
/** Each live chart's timer, whether a poll is under way, and how many polls in a row failed. */
const pollers = new Map<string, { timer: Timer; busy: boolean; failures: number }>()
/**
 * Live charts in their first poll, by call id: each holds a place under the
 * cap until it is armed, fails or is interrupted, or a stop frees it, and
 * learns there if /chart-stop, the session's end or a swap of the
 * conversation stopped it meanwhile (`stopped`, the reason). A stop frees the place at once, so a first poll
 * that never settles holds none after it.
 */
const pending = new Map<string, { stopped?: string }>()
/**
 * MCP tools the engine has held read-only at a check this session (an MCP
 * tool's word is its server's, per tool): each one's latest such check, as
 * its place in the count `heard`.
 */
const heardReadOnly = new Map<string, number>()
let heard = 0

/**
 * Polling through `$`. Whether a tool is read-only: on the first poll
 * (`known` absent), what the engine said at that poll's own check, which the
 * tool.check hook below hears inside the chart's call; on a timer's poll,
 * `known`, the tools the first poll found read-only, which outlive a reload
 * (the engine tells a hook its checks only inside a dispatch, never from a
 * timer). The session's verdict is asked on every poll.
 */
function liveIo($: EngineInterface, known?: readonly string[]): LiveIo {
  return {
    check: async (tool, input) => {
      const since = heard
      const verdict = await $.tool.check({ tool, input })
      return { verdict, isReadOnly: known === undefined ? (heardReadOnly.get(tool) ?? 0) > since : known.includes(tool) }
    },
    call: async (tool, input) => {
      const res = await $.tool.call({ ...input, tool } as unknown as ToolCallArgs)
      if (res.deny !== undefined) return { deny: res.deny }
      return { text: res.text ?? resultBody(res.result), isError: res.isError === true }
    },
    // A session that fetches through a subagent has no WebFetch tool to ask: its rules decide then, every
    // source's as the engine holds them, else the settings' alone.
    checkUrl: url =>
      webFetchCheck(
        input => $.tool.check({ tool: WEB_FETCH, input }),
        () =>
          sessionRules(
            async () => (await $.state.get({ plugin: 'engine', key: 'rules' })).value,
            () => $.settings.read({ key: 'permissions' }),
          ),
        url,
      ),
    // A plain GET: no headers, no body, and a redirect comes back as it is, never followed.
    fetch: async url => {
      const res = await $.http.fetch(url, { redirect: 'manual', timeoutMs: LIVE_FETCH_TIMEOUT_MS })
      const contentType = res.headers['content-type']
      return { status: res.status, text: res.text, ...(contentType !== undefined ? { contentType } : {}) }
    },
  }
}

/** A result's text where core set none (a hook answered the call): a string, an MCP result's text blocks, or JSON. */
export function resultBody(result: unknown): string {
  if (typeof result === 'string') return result
  const content = typeof result === 'object' && result !== null ? (result as { content?: unknown }).content : undefined
  if (Array.isArray(content)) {
    return content.flatMap(b => (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? [(b as { text: string }).text] : [])).join('\n')
  }
  return result === undefined ? '' : (JSON.stringify(result) ?? '')
}

/** Ends a live chart's polling; its last drawing stays, with the reason under it. */
async function stopLive($: EngineInterface, id: string, state: 'ended' | 'stopped', reason?: string): Promise<void> {
  pollers.get(id)?.timer.cancel()
  pollers.delete(id)
  await update($, live, list => list.filter(x => x.id !== id))
  await update($, memberOf(buffers, { requestId: id }), () => null)
  const at = await $.clock.now()
  const kept = reason !== undefined ? { reason: storedReason(reason) } : {}
  await update($, memberOf(charts, { requestId: id }), c =>
    c === null || c.live === undefined ? c : { ...c, live: { state, every: c.live.every, until: c.live.until, at, ...kept } },
  )
}

/**
 * Stops the live charts `doomed` picks by call id, every one when it is left
 * out, those still in their first poll too, and resolves to how many. Their
 * timers stop, and those in their first poll learn it and give up their
 * places under the cap, before anything is awaited.
 */
async function stopLiveCharts($: EngineInterface, reason: string, doomed: (id: string) => boolean = () => true): Promise<number> {
  const starting: string[] = []
  for (const [id, slot] of pending) {
    if (!doomed(id)) continue
    slot.stopped = reason
    pending.delete(id)
    starting.push(id)
  }
  for (const [id, poller] of pollers) {
    if (!doomed(id)) continue
    poller.timer.cancel()
    pollers.delete(id)
  }
  const entries = (await read($, live)).filter(x => doomed(x.id))
  for (const entry of entries) await stopLive($, entry.id, 'stopped', reason)
  return new Set([...starting, ...entries.map(x => x.id)]).size
}

/**
 * The ids of the calls `rows` hold. Read after a swap, the rows are the
 * conversation's newest 4096, so a chart's call older than that counts as gone.
 */
export function heldCallIds(rows: readonly SessionMessage[]): ReadonlySet<string> {
  return new Set(rows.flatMap(row => row.toolUses.map(use => use.tool_use_id)))
}

/**
 * Which live charts a swap of the conversation stops, and why: those whose
 * calls `held` (the calls the conversation holds once swapped) lacks, or every
 * one when the transcript could not be read (`held` undefined).
 */
export function swapStops(held: ReadonlySet<string> | undefined): { readonly reason: string; readonly doomed: (id: string) => boolean } {
  if (held === undefined) return { reason: 'the conversation was swapped', doomed: () => true }
  return { reason: 'the conversation no longer holds its call', doomed: id => !held.has(id) }
}

/**
 * Whether a swap of the conversation has a live chart to judge: one polling
 * (`polling`), one in its first poll (`starting`), or one listed whose timer a
 * reload has yet to start again (`listed`, read only when neither holds one).
 * Without one, the swap reads no transcript.
 */
export async function swapHasLive(polling: number, starting: number, listed: () => Promise<readonly unknown[]>): Promise<boolean> {
  return polling > 0 || starting > 0 || (await listed()).length > 0
}

/**
 * One poll of a live chart: its data replaced whole, or the failure kept for
 * its footnote; a refusal, or the third failure in a row, stops it. A stop
 * while the poll is under way takes its poller away, and the poll then
 * writes nothing.
 */
async function pollTick($: EngineInterface, id: string): Promise<void> {
  const poller = pollers.get(id)
  if (poller === undefined || poller.busy) return
  poller.busy = true
  const current = () => pollers.get(id) === poller
  try {
    const entry = (await read($, live)).find(x => x.id === id)
    if (!current()) return
    if (entry === undefined) {
      poller.timer.cancel()
      pollers.delete(id)
      return
    }
    const now = await $.clock.now()
    if (!current()) return
    if (now >= entry.until) {
      await stopLive($, id, 'ended')
      return
    }
    try {
      const polled = await pollLive(liveIo($, entry.readOnlyTools), entry.spec, { now, title: entry.title, ...(entry.unit !== undefined ? { unit: entry.unit } : {}), strict: false })
      if (!current()) return
      const data = entry.spec.append === true ? appendLive(await read($, memberOf(buffers, { requestId: id })), polled, entry.spec) : polled
      if (!current()) return
      // Each write checks again as it applies: update tries again after a write that raced it, a stop's included.
      if (entry.spec.append === true) await update($, memberOf(buffers, { requestId: id }), b => (current() ? bufferOf(data) : b))
      if (!current()) return
      poller.failures = 0
      const stored: StoredChart = { ...compactChart(data, entry.style ?? chooseStyle(data)), live: { state: 'on', every: entry.spec.every, until: entry.until } }
      await update($, memberOf(charts, { requestId: id }), c => (current() ? stored : c))
    } catch (error) {
      if (!current()) return
      poller.failures += 1
      const reason = storedReason(toChartError(error).message)
      if (error instanceof GateRefusal) await stopLive($, id, 'stopped', reason)
      else if (poller.failures >= LIVE_FAILURES_MAX) await stopLive($, id, 'stopped', `${poller.failures} polls in a row failed, the last: ${reason}`)
      else await update($, memberOf(charts, { requestId: id }), c => (c === null || c.live === undefined || !current() ? c : { ...c, live: { ...c.live, reason } }))
    }
  } catch (error) {
    $.ui.log(`charts: a live chart's poll failed: ${describeError(error)}`, { to: 'debug' })
  } finally {
    poller.busy = false
  }
}

/** Starts (or restarts) a live chart's timer. */
function armLive($: EngineInterface, entry: LiveEntry): void {
  pollers.get(entry.id)?.timer.cancel()
  pollers.set(entry.id, { timer: $.clock.every(entry.spec.every * SECOND, () => void pollTick($, entry.id)), busy: false, failures: 0 })
}

/**
 * Why a live chart from a subagent's loop (a teammate's, a workflow's or the
 * engine's own fork too: any call with an agent id) is refused: it would poll
 * on after that loop ends, in a row nobody watches, and /chart-stop is the
 * main conversation's.
 */
const SUBAGENT_LIVE = 'a subagent cannot start a live chart, since it would poll on after the subagent ends. Draw the data once with series or file, or leave the live chart to the main conversation.'

/** What a check of a Read of a path came to: the decision and its rule, or why it could not be checked (`error`). */
type ReadCheck = { readonly decision: string; readonly rule?: string; readonly error?: string }

async function readCheck($: EngineInterface, path: string): Promise<ReadCheck> {
  try {
    const verdict = await $.tool.check({ tool: 'Read', input: { file_path: path } })
    return { decision: verdict.decision, ...(verdict.rule ? { rule: stripControls(verdict.rule) } : {}) }
  } catch (error) {
    return { decision: 'unchecked', error: describeError(error) }
  }
}

const ruleNote = (check: ReadCheck): string => (check.rule ? ` (${check.rule})` : '')

/** Why a person is asked about a read Read does not allow: its check's word on `what`. */
const doubtNote = (check: ReadCheck, what: string): string =>
  check.error !== undefined ? `whether Read may open ${what} could not be checked (${check.error})` : `Read would ask before opening ${what}${ruleNote(check)}`

/**
 * The session's working directories: its project root (`$.session.root()`,
 * which a shell `cd` does not move) and the directories added to it (the
 * engine's `rules` value lists those), each resolved as a file chart's path
 * is. Not the directory a loop runs in (`$.session.cwd()`): a shell `cd`, or
 * the call that starts a subagent, may put that anywhere. One that cannot be
 * read or resolved is left out, so a read there is judged by Read alone.
 */
async function workingRoots($: EngineInterface): Promise<string[]> {
  const dirs: string[] = []
  try {
    dirs.push(await $.session.root())
  } catch {
    // No project root known: the added directories alone.
  }
  try {
    const rules = (await $.state.get({ plugin: 'engine', key: 'rules' })).value
    for (const dir of rules?.directories ?? []) dirs.push(dir.path)
  } catch {
    // None served (kept on another machine, or too large), or the read failed: the working directory alone.
  }
  const roots: string[] = []
  for (const dir of dirs) {
    try {
      const real = (await $.fs.stat(dir, { resolve: true })).realPath
      if (real !== undefined && real !== '') roots.push(real)
    } catch {
      // Left out.
    }
  }
  return roots
}

/**
 * The check of a file chart under any verdict but a deny. The run reads the
 * file where its path leads (a link, a `..`, macOS's /tmp in /private/tmp),
 * and the session's decider saw the path alone. A deny by Read of the path or
 * of where it leads is a deny, as the run would refuse it. A path that leads
 * elsewhere keeps `verdict` only where Read allows that place or a working
 * directory holds it, else it is denied, naming that place for the model's
 * next call (strayReason, which the run applies again). Under an allow, a file
 * Read does not allow goes to a person: the path, or where it leads when that
 * is elsewhere. A path that cannot be looked at, or whose landing place the
 * engine withholds, keeps `verdict` but for that allow rule: the run resolves
 * it again, so a link planted or retargeted later is judged where it lands.
 */
async function fileCheck($: EngineInterface, file: string, verdict: ToolCheckResult): Promise<ToolCheckResult> {
  // The paths as the dialog shows them: the model wrote them, so no control or bidi character reorders what the person reads.
  const path = stripControls(file)
  const named = await readCheck($, file)
  if (named.decision === 'deny') return { decision: 'deny', reason: `Chart not drawn: this session's permission rules deny reading ${path}${ruleNote(named)}.` }
  let real: string | undefined
  try {
    real = (await $.fs.stat(file, { resolve: true })).realPath
  } catch {
    real = undefined
  }
  if (real === undefined || real === '' || real === file) {
    if (verdict.decision !== 'allow' || named.decision === 'allow') return verdict
    return { decision: 'ask', reason: `A person must approve this chart's read of ${path}: ${doubtNote(named, 'it')}.` }
  }
  const there = stripControls(real)
  const landed = await readCheck($, real)
  if (landed.decision === 'deny') return { decision: 'deny', reason: `Chart not drawn: this session's permission rules deny reading ${there}${ruleNote(landed)}, where ${path} leads.` }
  const stray = await strayReason(file, real, landed.decision, () => workingRoots($))
  if (stray !== undefined) return { decision: 'deny', reason: `Chart not drawn: ${stray}` }
  // What is read is where it lands: under an allow, Read's doubt there goes to a person, as it would for that path itself.
  if (verdict.decision !== 'allow' || landed.decision === 'allow') return verdict
  return { decision: 'ask', reason: `A person must approve this chart's read of ${path}, which leads to ${there}: ${doubtNote(landed, there)}.` }
}

/** A live chart's title and unit, held to what inline and file charts are: controls and blank braille cells dropped, the title cut to TITLE_MAX, a unit over UNIT_MAX refused. */
function liveLabels(req: Extract<ChartRequest, { kind: 'live' }>): { readonly title: string; readonly unit?: string } {
  const title = stripName(req.title ?? '').trim().slice(0, TITLE_MAX) || 'Live chart'
  if (req.unit === undefined) return { title }
  if (req.unit.length > UNIT_MAX) throw new ChartError('bad-input', `unit must be a string of at most ${UNIT_MAX} characters.`)
  const unit = stripName(req.unit).trim()
  return unit === '' ? { title } : { title, unit }
}

/**
 * `work`, or a rejection with `interrupted()` as soon as `signal` aborts: an
 * interrupted call stops waiting for a poll that may never settle. The work
 * runs on unawaited, and how it ends then goes nowhere.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal, interrupted: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(interrupted())
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
  })
}

/**
 * A live chart's first poll, inside its call: the gate and the data as the
 * model reads them; then the timer. Its place under the cap is held from
 * before the poll (calls of the tool may run side by side) until the call
 * ends, an interrupt (`signal`) ends the wait for a poll that never settles,
 * or a stop frees it; it starts no timer when its call was interrupted or a
 * stop came meanwhile.
 */
async function startLive($: EngineInterface, id: string | undefined, req: Extract<ChartRequest, { kind: 'live' }>, signal: AbortSignal): Promise<string> {
  if (id === undefined) throw new ChartError('bad-input', 'a live chart needs the id of its call.')
  const labels = liveLabels(req)
  const now = await $.clock.now()
  const listed = await read($, live)
  // Counted and held with no await between, so charts started side by side each count the others.
  const others = new Set([...listed.filter(x => x.until > now).map(x => x.id), ...pending.keys()])
  others.delete(id)
  if (others.size >= LIVE_CHARTS_MAX) throw new ChartError('too-large', `${others.size} live charts are running, the most at once. /${STOP_COMMAND} stops them.`)
  const slot: { stopped?: string } = {}
  pending.set(id, slot)
  const interrupted = () => new ChartError('read-error', 'the call was interrupted during the first poll, so the live chart did not start.')
  try {
    if (signal.aborted) throw interrupted()
    const polled = await untilAborted(pollLive(liveIo($), req.live, { now, ...labels, strict: true }), signal, interrupted)
    const data = req.live.append === true ? appendLive(null, polled, req.live) : polled
    const style = chooseStyle(data, req.style)
    const until = now + req.live.minutes * MINUTE
    const stored: StoredChart = { ...compactChart(data, style), live: { state: 'on', every: req.live.every, until } }
    // Every query passed the gate, so every query tool was held read-only.
    const entry: LiveEntry = { id, spec: req.live, until, ...labels, style, readOnlyTools: [...new Set(req.live.queries.flatMap(q => (q.tool !== undefined ? [q.tool] : [])))] }
    if (req.live.append === true) await update($, memberOf(buffers, { requestId: id }), () => bufferOf(data))
    await update($, memberOf(charts, { requestId: id }), () => stored)
    await update($, live, list => [...list.filter(x => x.id !== id), entry])
    // Checked with no await before the timer starts: a stop from here on finds it among the pollers.
    if (signal.aborted || slot.stopped !== undefined) {
      await stopLive($, id, 'stopped', slot.stopped ?? 'the call was interrupted')
      if (signal.aborted) throw interrupted()
      return resultText(data, undefined, `Live: stopped during its first poll (${slot.stopped}), so it is not redrawn.`)
    }
    armLive($, entry)
    const why = undrawableReason(stored)
    const polls = `Live: redrawn every ${req.live.every} s until ${clockLabel(until)} local time. Later polls do not come back to you; /${STOP_COMMAND} stops it.`
    return resultText(data, why === undefined ? drawnLine(stored) : undefined, why === undefined ? polls : `${polls} Not drawn yet: ${why}.`)
  } finally {
    // Its own place alone: a stop may have freed it, and another chart taken a place since.
    if (pending.get(id) === slot) pending.delete(id)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      const registered = await $.tool.register({
        name: 'chart',
        title: 'Chart',
        description: TOOL_DESCRIPTION,
        inputSchema: INPUT_SCHEMA,
        // In the tool list from the start, so the model reaches for it unasked.
        isDeferred: false,
        // Not marked read-only: /mcp would show it so, yet a live chart GETs URLs and re-runs MCP tools on a timer.
        isConcurrencySafe: true,
      })
      if (registered.tool !== TOOL) $.ui.log(`charts: the chart tool registered as ${registered.tool}, which its hooks (${TOOL}) do not hear.`, { to: 'debug' })
    } catch (error) {
      $.ui.log(`charts: the chart tool did not register: ${describeError(error)}`, { to: 'debug' })
    }
    try {
      await $.command.register({ name: 'chart-stop', description: 'Stop every live chart' })
    } catch (error) {
      $.ui.log(`charts: /chart-stop did not register: ${describeError(error)}`, { to: 'debug' })
    }
    // A reload stopped the old module's timers: start the live charts' again, and end those whose time is up.
    try {
      const now = await $.clock.now()
      for (const entry of await read($, live)) {
        if (entry.until > now) armLive($, entry)
        else await stopLive($, entry.id, 'ended')
      }
    } catch (error) {
      $.ui.log(`charts: the live charts did not restart: ${describeError(error)}`, { to: 'debug' })
    }
    return next(e)
  })

  // The conversation ends (/clear, a resume, an exit): every live chart stops, so none polls on unseen. The
  // timers stop before anything is awaited, well inside the short bound the end runs under. /rewind,
  // /branch and the other swaps that keep the session raise session.load instead (below).
  on('session.end', async ($, e, next) => {
    try {
      await stopLiveCharts($, 'the conversation ended')
    } catch (error) {
      $.ui.log(`charts: the live charts did not stop: ${describeError(error)}`, { to: 'debug' })
    }
    return next(e)
  })

  // The conversation was swapped (/rewind, /branch, /btw's fork, a plan's swap, a plugin's
  // $.session.load): a live chart whose call the conversation no longer holds stops, so none polls on for
  // a row nobody sees; one whose call it still holds, as after a branch, polls on. The transcript is read
  // once the swap is bound, and only when a live chart is polling, starting or listed; where it cannot be
  // read, every live chart stops. A swap is never vetoed here, and next's answer goes up as it came.
  on('session.load', async ($, e, next) => {
    const result = await next(e)
    if (result.skip !== undefined) return result
    try {
      if (!(await swapHasLive(pollers.size, pending.size, () => read($, live)))) return result
      let held: ReadonlySet<string> | undefined
      try {
        held = heldCallIds(await $.session.messages())
      } catch {
        held = undefined
      }
      const { reason, doomed } = swapStops(held)
      await stopLiveCharts($, reason, doomed)
    } catch (error) {
      $.ui.log(`charts: the live charts did not stop: ${describeError(error)}`, { to: 'debug' })
    }
    return result
  }).catch(($, e, next) => next(e))

  // The engine's word that an MCP tool holds a call read-only, at any check of it. The engine sets
  // and pins it, so no hook forges it, and for an MCP tool it is the server's.
  on('tool.check', { isReadOnly: true }, ($, e, next) => {
    if (e.tool.startsWith('mcp__')) heardReadOnly.set(e.tool, ++heard)
    return next(e)
  }).catch(($, e, next) => next(e))

  // The model's call of the chart tool, as the session decided it. A rule that allows the tool, or a mode
  // that allows every call, would let a live chart poll URLs and MCP tools, or a file chart read a file
  // Read would ask about, with nobody asked: such a call goes to a person (fileCheck for a file). A hook's
  // ask is a person's (ToolCheckResult.plugin): no classifier's allow settles it, a rule for the whole
  // tool is not kept, and where nobody can be asked it is a deny. The types name no mode that settles it,
  // bypass included. The mode's own ask, a rule's ask and a deny stand: the dialog or auto mode's
  // classifier reviews those with the input in view. That input names a file chart's path alone, so under
  // every verdict but a deny a file is judged where its path leads too: one Read is denied there is
  // denied, and one outside the working directories that Read does not allow is denied, naming it for
  // the next call. A live chart from a subagent's loop is denied, whatever the session decided: the run
  // refuses it, so nobody is asked. The matcher names the tool as the tool.run hook does: were the
  // registered name another, neither would hear the call, and a call no hook answers fails.
  on('tool.check', { tool: 'mcp__charts__chart' }, async ($, e, next) => {
    const verdict = await next(e)
    if (verdict.decision === 'deny') return verdict
    let request: ChartRequest
    try {
      request = parseChartInput(e.input)
    } catch {
      // The run refuses this input before it reads or polls anything.
      return verdict
    }
    if (request.kind === 'live' && e.agentId !== undefined) return { decision: 'deny', reason: `Chart not drawn: ${SUBAGENT_LIVE}` }
    if (request.kind === 'file') return fileCheck($, request.path, verdict)
    if (verdict.decision !== 'allow') return verdict
    if (request.kind === 'live') return { decision: 'ask', reason: describeLive(request.live) }
    return verdict
  }).catch(async ($, e, next) => {
    const verdict = await next(e)
    return verdict.decision === 'deny' ? verdict : { decision: 'ask', reason: 'A person must approve this chart call: the charts plugin could not check it.' }
  })

  on('command.run', { command: 'chart-stop' }, async $ => {
    const stopped = await stopLiveCharts($, `stopped by /${STOP_COMMAND}`)
    return { text: stopped === 0 ? 'No live chart is running.' : `Stopped ${stopped} live chart${stopped === 1 ? '' : 's'}.` }
  })

  // The section that has the model chart unasked: only where the request offers the tool and someone sees the rows.
  on('prompt.compose', async ($, e, next) => {
    const composed = await next(e)
    if (!e.tools.includes(TOOL) || e.traits.includes('bare') || e.traits.includes('print')) return composed
    return { sections: [...composed.sections, { id: PROMPT_SECTION_ID, text: PROMPT_SECTION, scope: 'session' }] }
  })

  // The tool's body. Nothing sits beneath it, so it never calls next; its signal says the call was interrupted.
  on('tool.run', { tool: 'mcp__charts__chart' }, async ($, e, next) => {
    try {
      const request = parseChartInput(e)
      if (request.kind === 'live') {
        // Refused before any poll. The check denies it too, so nobody is asked; this holds whatever answered the check.
        if (e.agentId !== undefined) throw new ChartError('bad-input', SUBAGENT_LIVE)
        const text = await startLive($, typeof e.tool_use_id === 'string' && e.tool_use_id !== '' ? e.tool_use_id : undefined, request, next.signal)
        return { result: text, content: [{ type: 'text', text }] }
      }
      const data = await loadChart(
        {
          read: (path, length) => $.fs.read(path, { length }),
          checkRead: path => $.tool.check({ tool: 'Read', input: { file_path: path } }),
          stat: path => $.fs.stat(path, { resolve: true }),
          roots: () => workingRoots($),
        },
        request,
      )
      const stored = compactChart(data, chooseStyle(data, request.style))
      const id = typeof e.tool_use_id === 'string' && e.tool_use_id !== '' ? e.tool_use_id : undefined
      // Values the axes cannot draw get the summary alone: nothing is stored, so the row stays plain.
      const why = undrawableReason(stored)
      const drawn = id !== undefined && why === undefined
      if (drawn) await update($, memberOf(charts, { requestId: id }), () => stored)
      const text = resultText(data, drawn ? drawnLine(stored) : undefined, why === undefined ? undefined : `Chart not drawn: ${why}.`)
      return { result: text, content: [{ type: 'text', text }] }
    } catch (error) {
      return { deny: deniedText(error) }
    }
  }).catch(($, e, next) => ({ deny: `Chart not drawn: the chart tool failed (${describeError(next.error)}).` }))

  // Only this tool's rows: every other tool row never reaches this hook.
  on('ui.render', { component: 'ToolUse', props: { tool: 'mcp__charts__chart' } }, async ($, e, next) => {
    const p = e.props
    if (p.tool !== TOOL || p.isRunning || p.isErrored || p.isInterrupted) return next(e)
    const chart = await read($, memberOf(charts, e))
    // Checked again here: a renderer that loops cannot be caught, and state can outlive the code that stored it.
    if (chart === null || undrawableReason(chart) !== undefined) return next(e)
    const row = await next(e)
    const columns = chartColumns(e.viewport?.columns)
    const note = footnote(chart)

    if (e.surface === 'terminal') {
      const { Box, Raster, Text } = $.ui.resolve(e)
      let body: RenderElement
      if (chart.style === 'braille') {
        const frame = renderBrailleChart(chart, { columns, rows: BRAILLE_ROWS })
        body = <Raster key="chart" columns={frame.columns} rows={frame.rows} cells={frame.cells} />
      } else {
        body = sparkBody({ Box, Text }, chart, columns)
      }
      return (
        <Box flexDirection="column">
          {row}
          <Text dimColor wrap="truncate-end">
            {headline(chart)}
          </Text>
          {body}
          {note !== undefined && <Text dimColor>{note}</Text>}
        </Box>
      )
    }

    // Desktop, VS Code and mobile have no Raster: sparkline rows there, whatever the style.
    const { Box, Text } = $.ui.resolve(e)
    const content = [
      <Text dimColor wrap="truncate-end">
        {headline(chart)}
      </Text>,
      sparkBody({ Box, Text }, chart, Math.min(columns, 90)),
      ...(note !== undefined ? [<Text dimColor>{note}</Text>] : []),
    ]
    // On mobile a border on the Box that holds the row and the chart asks for a card.
    return e.surface === 'mobile' ? (
      <Box flexDirection="column" borderStyle="round">
        {row}
        {content}
      </Box>
    ) : (
      <Box flexDirection="column">
        {row}
        {content}
      </Box>
    )
  }).catch(($, e, next) => next(e))
}
