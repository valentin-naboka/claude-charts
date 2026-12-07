// One checked request to ChartData (inline series, or a file read only where
// the session's permission rules let Read open it, judged where its path
// leads), the stored form the row draws, and the texts around it.
import type { StoredChart, StoredLive, StoredPoint, StoredSeries } from '../types'
import { isDataFileName } from './input'
import type { ChartRequest } from './input'
import { inlineChart, parseTableText, tableToChart } from './lib/data'
import { chartWindow, clipPoints, downsampleMinMax, pickSeries } from './lib/downsample'
import { formatValue, isPercentUnit, valueExtent } from './lib/scale'
import { summarize } from './lib/summary'
import { stripControls, stripName } from './lib/text'
import { clockLabel, rangeLabel } from './lib/time'
import { ChartError, describeError, toChartError } from './lib/types'
import type { ChartData, Point } from './lib/types'
import { AUTO_BRAILLE_MAX, BRAILLE_MAX_SERIES, SPARK_MAX_ROWS } from './spec'
import type { Style } from './spec'

/** Points kept per stored series: min-max pairs, plenty for 240 dot columns. */
export const STORED_POINTS = 600
/** The text the model reads stays under this. */
export const RESULT_MAX_CHARS = 1450

/** The session's verdict on reading a path with Read, as `$.tool.check` answers it. */
export type ReadVerdict = { readonly decision: 'allow' | 'ask' | 'deny'; readonly reason?: string; readonly rule?: string }

/** The most bytes a file may hold: what one `$.fs.read` answers. */
export const FILE_MAX_BYTES = 4 * 1024 * 1024

/** What `$.fs.stat(path, { resolve: true })` says of a path, as far as loadChart reads it. */
export type FileStat = {
  readonly kind: 'file' | 'dir' | 'other'
  readonly size: number
  /** Where the path lands, every link followed; absent when it leads nowhere or the engine withheld it. */
  readonly realPath?: string
}

/** What loadChart needs from `$`: the session's verdict on a Read of a path, where a path leads, the working directories, and a ranged read. */
export type ChartIo = {
  readonly checkRead: (path: string) => Promise<ReadVerdict>
  /** `$.fs.stat(path, { resolve: true })`. */
  readonly stat: (path: string) => Promise<FileStat>
  /** The session's working directories (its project root and those added to it), each resolved as `stat` resolves a path; one it cannot resolve is left out. */
  readonly roots: () => Promise<readonly string[]>
  /** At most `length` bytes of the file as text, read as a range, which only a regular file answers. */
  readonly read: (path: string, length: number) => Promise<string>
}

/**
 * The chart a request names. A file is read only when the session would not
 * deny the Read tool that path, nor the path it leads to: a deny rule (such
 * as one for `.env` files) binds this tool too, though `$.fs.read` itself
 * honours no rule. An `ask` of the path passes, since the call itself went
 * through the session's permission check with the path in its input; that
 * check saw the path alone, so a path that leads elsewhere is read there only
 * where Read allows it or a working directory holds it (strayReason), judged
 * again here right before the read. Before anything is read, the path must
 * lead to a regular file of at most 4 MiB, and a link must land on a `.csv`,
 * `.tsv` or `.json` file. Throws ChartError.
 */
export async function loadChart(io: ChartIo, req: Exclude<ChartRequest, { readonly kind: 'live' }>): Promise<ChartData> {
  if (req.kind === 'series') return inlineChart({ title: req.title, unit: req.unit, series: req.series })
  const path = req.path
  // The rules first: a path they deny is not even looked at.
  await checkRead(io, path)
  let stat: FileStat
  try {
    stat = await io.stat(path)
  } catch (error) {
    throw new ChartError('read-error', `could not read ${path}: ${describeError(error)}. Pass a real absolute path to a file of at most 4 MiB.`)
  }
  if (stat.kind === 'dir') throw new ChartError('read-error', `${path} is a directory. Pass a CSV, TSV or JSON file.`)
  if (stat.kind !== 'file') throw new ChartError('read-error', `${path} is not a regular file (it is a pipe, a device, a socket or a broken link). Pass a CSV, TSV or JSON file.`)
  if (stat.size > FILE_MAX_BYTES) throw new ChartError('too-large', `${path} holds ${stat.size} bytes; the limit is ${FILE_MAX_BYTES} (4 MiB). Aggregate the rows, or write only the columns to chart.`)
  const real = stat.realPath
  if (real === undefined || real === '') throw new ChartError('read-error', `could not tell where ${path} leads, so it is not read.`)
  if (real !== path) {
    // A link is judged where it lands: its name says nothing of the file it opens.
    if (!isDataFileName(real)) throw new ChartError('read-error', `${path} leads to ${real}, which is not a .csv, .tsv or .json file.`)
    const landed = await checkRead(io, real, path)
    const stray = await strayReason(path, real, landed.decision, io.roots)
    if (stray !== undefined) throw new ChartError('read-error', stray)
  }
  let text: string
  try {
    // A range: a pipe or a device put there since the stat is refused, not waited on. The file read is
    // `real`, where the stat found the path lands. The gap no check closes is the race between that stat
    // and this read: a directory on the way to `real`, or `real` itself, swapped for a link meanwhile is
    // followed, and the file it leads to is read unjudged.
    text = await io.read(real, FILE_MAX_BYTES)
  } catch (error) {
    throw new ChartError('read-error', `could not read ${path}: ${describeError(error)}. Pass a real absolute path to a file of at most 4 MiB.`)
  }
  const title = req.title ?? baseName(path)
  const parsed = parseTableText(text)
  if ('series' in parsed) return inlineChart({ title, unit: req.unit, series: parsed.series })
  return tableToChart(parsed.table, {
    title,
    ...(req.unit !== undefined ? { unit: req.unit } : {}),
    ...(req.x !== undefined ? { x: req.x } : {}),
    ...(req.columns !== undefined ? { columns: req.columns } : {}),
    ...(req.split !== undefined ? { split: req.split } : {}),
  })
}

/** The session's verdict on Read opening `path`; throws on a deny. `via` is the path the model passed, when `path` is where it leads. */
async function checkRead(io: ChartIo, path: string, via?: string): Promise<ReadVerdict> {
  let verdict: ReadVerdict
  try {
    verdict = await io.checkRead(path)
  } catch (error) {
    throw new ChartError('read-error', `could not check whether this session may read ${path}: ${describeError(error)}`)
  }
  if (verdict.decision === 'deny') {
    const rule = verdict.rule ? ` (${verdict.rule})` : ''
    const where = via === undefined ? '' : `, where ${via} leads`
    throw new ChartError('read-error', `this session's permission rules deny reading ${path}${rule}${where}.`)
  }
  return verdict
}

/**
 * Why a file chart may not read `real`, where its path leads (a path other
 * than `path`), or undefined when it may. The call's decider (a rule, the
 * dialog, auto mode's classifier) saw `path` alone, so the read goes on, with
 * that verdict kept, only where Read allows `real` (`landed`, its verdict
 * there) or a working directory holds it (`roots`, asked only then). The
 * reason names `real`, so the model's next call puts the file it reads to the
 * decider. The check and the run both apply it.
 */
export async function strayReason(path: string, real: string, landed: string, roots: () => Promise<readonly string[]>): Promise<string | undefined> {
  if (landed === 'allow' || isUnder(real, await roots())) return undefined
  const there = stripControls(real)
  const where = `${stripControls(path)} leads to ${there}, which is outside the working directories and which Read does not allow outright.`
  // A name the model cannot read back whole is one it cannot pass.
  if (there !== real) return `${where} Its name holds characters a call cannot pass, so it is not read.`
  return `${where} Call the chart tool again with file set to ${there}, so the permission check judges the file that is read.`
}

/**
 * Whether `real` is one of `roots` or inside one, every path resolved the
 * same way. A root spelled from `/` parts at `/` alone, as a POSIX name may
 * hold a backslash; a Windows root at either separator.
 */
export function isUnder(real: string, roots: readonly string[]): boolean {
  return roots.some(root => {
    const seps = root.startsWith('/') ? ['/'] : ['\\', '/']
    let base = root
    while (seps.some(sep => base.endsWith(sep))) base = base.slice(0, -1)
    return real === base || seps.some(sep => real.startsWith(base + sep))
  })
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(p => p !== '')
  return parts[parts.length - 1] ?? 'Chart'
}

/** `style` as asked, else braille for a few series that share one unit, else sparklines. */
export function chooseStyle(data: ChartData, style?: Style): Style {
  if (style !== undefined) return style
  const units = new Set(data.series.map(s => (s.unit ?? data.unit ?? '').trim()))
  return data.series.length <= AUTO_BRAILLE_MAX && units.size <= 1 ? 'braille' : 'sparklines'
}

/**
 * What the row keeps to draw: the series the style draws (8 lines or 20
 * rows, the largest by average), each clipped to the window and min-max
 * downsampled, with no undefined fields. `hidden` counts the rest. Text is
 * cleaned: it comes from the model or a file, and a control character makes
 * the surface refuse the row.
 */
export function compactChart(data: ChartData, style: Style): StoredChart {
  const span = chartWindow(data, data.series)
  const { drawn, hidden } = pickSeries(data.series, style === 'braille' ? BRAILLE_MAX_SERIES : SPARK_MAX_ROWS)
  const series = drawn.map((s, i): StoredSeries => {
    // Points already in order inside the window are downsampled as they are: a copy of a long series costs memory.
    const clipped = span === undefined ? [] : inWindow(s.points, span.from, span.to) ? s.points : clipPoints(s.points, span.from, span.to)
    const points = downsampleMinMax(clipped, STORED_POINTS).map(([t, v]): StoredPoint => [t, v])
    const name = cleanName(s.name) || `series ${i + 1}`
    const unit = s.unit ? cleanName(s.unit) : ''
    return { name, points, ...(s.slot !== undefined ? { slot: s.slot } : {}), ...(unit ? { unit } : {}) }
  })
  const unit = data.unit ? cleanName(data.unit) : ''
  const note = data.note ? cleanText(data.note) : ''
  return {
    style,
    title: cleanName(data.title) || 'Chart',
    ...(unit ? { unit } : {}),
    x: data.x ?? 'time',
    series,
    from: span?.from ?? data.from,
    to: span?.to ?? data.to,
    ...(note ? { note } : {}),
    hidden,
  }
}

/** Whether `points` are already what clipPoints returns for [from, to]: times in order inside it, values finite or null. */
function inWindow(points: readonly Point[], from: number, to: number): boolean {
  let prev = -Infinity
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    if (!Array.isArray(p)) return false
    const t: unknown = p[0]
    const v: unknown = p[1]
    if (typeof t !== 'number' || !(t >= from && t <= to) || t < prev) return false
    if (v !== null && (typeof v !== 'number' || !Number.isFinite(v))) return false
    prev = t
  }
  return true
}

/** `text` as one drawable line, trimmed. */
export function cleanText(text: string): string {
  return stripControls(text).trim()
}

/** A name, unit or title as one drawable line, trimmed: cleanText, less the blank braille cell (stripName). */
export function cleanName(text: string): string {
  return stripName(text).trim()
}

/**
 * Why this chart is not worth drawing, or undefined when it is. The lib's
 * axes clamp values near 1.8e308, values that dwarf their spread and values
 * near the smallest doubles, so they end, but such a chart draws as a flat
 * line on a coarse axis. It gets its summary and no drawing. The guard also
 * keeps the row safe if an axis regresses: a render hook that loops freezes
 * the hooks runtime.
 */
export function undrawableReason(chart: Pick<ChartData, 'series'>): string | undefined {
  const extent = valueExtent(chart.series)
  if (extent === undefined) return undefined
  const big = Math.max(Math.abs(extent.lo), Math.abs(extent.hi))
  const span = extent.hi - extent.lo
  if (big > 1e300) return 'a value is beyond 1e300 in size, too large to draw'
  if (big > 0 && big < 1e-100) return 'every value is within 1e-100 of zero, too small to draw'
  if (span > 0 && span < big * 1e-12) return 'the values vary by less than a trillionth of their size, too little to draw'
  return undefined
}

/** The text result: what was drawn, then the lib's per-series summary of the full data (saying when the series names come from the data), then `note`. */
export function resultText(data: ChartData, drawn: string | undefined, note?: string): string {
  const head = drawn === undefined ? '' : `${drawn}\n`
  const tail = note === undefined ? '' : `\n${note}`
  return `${head}${summarize(data, { maxChars: RESULT_MAX_CHARS - head.length - tail.length, markDataNames: true })}${tail}`
}

/** The first line of the result, which the person reads too: what was drawn under the call. */
export function drawnLine(chart: StoredChart): string {
  const n = chart.series.length
  const what = chart.style === 'braille' ? `a braille chart of ${n} series` : `${n} sparkline rows`
  const rest = chart.hidden > 0 ? ` (${chart.hidden} smaller series left out)` : ''
  return `Drawn for the person: ${what}${rest}.`
}

/** The error result the model reads: the kind and the whole reason, on one line. */
export function deniedText(error: unknown): string {
  const e = toChartError(error)
  // A reason may quote a file, a result or an engine: no escape sequence or invisible character reaches the model or a terminal.
  const reason = stripControls(e.message).replace(/\s+/g, ' ').trim() || 'unknown error'
  return `Chart not drawn (${e.kind}): ${reason.length > 1000 ? `${reason.slice(0, 999)}.` : reason}`
}

/** The line over the chart: title, unit, and the window (local time, or the x range). */
export function headline(chart: StoredChart, offsetMin?: number): string {
  const unit = chart.unit ? ` (${isPercentUnit(chart.unit) ? '%' : chart.unit})` : ''
  const span = chartWindow(chart, chart.series)
  if (span === undefined) return `${chart.title}${unit}`
  const window = chart.x === 'number' ? `x ${formatValue(span.from)} to ${formatValue(span.to)}` : rangeLabel(span.from, span.to, offsetMin)
  return `${chart.title}${unit}, ${window}`
}

/** The line under the chart, when there is something to say: a note, left-out series, and where a live chart stands. */
export function footnote(chart: StoredChart, offsetMin?: number): string | undefined {
  const parts: string[] = []
  if (chart.note) parts.push(chart.note)
  if (chart.hidden > 0) parts.push(`${chart.hidden} more series not drawn (the smallest by average).`)
  const live = liveLine(chart.live, offsetMin)
  if (live !== undefined) parts.push(live)
  return parts.length > 0 ? parts.join(' ') : undefined
}

/** Where a live chart stands, in local time: polling, ended, or stopped and why. */
export function liveLine(live: StoredLive | undefined, offsetMin?: number): string | undefined {
  if (live === undefined) return undefined
  if (live.state === 'on') {
    const failed = live.reason ? ` The last poll failed: ${sentence(live.reason)}` : ''
    return `Live: redrawn every ${live.every} s until ${clockLabel(live.until, { offsetMin })}.${failed}`
  }
  const at = clockLabel(live.at ?? live.until, { offsetMin })
  if (live.state === 'ended') return `Live chart ended at ${at}.`
  return `Live chart stopped at ${at}: ${sentence(live.reason ?? 'stopped')}`
}

function sentence(text: string): string {
  const line = cleanText(text).replace(/\s+/g, ' ')
  return /[.!?]$/.test(line) ? line : `${line}.`
}
