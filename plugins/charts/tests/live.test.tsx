import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On, RenderPropsOf, SessionMessage, ToolCallResult } from 'claude-code'

import { isUnder, liveLine, strayReason } from '../hooks/chart'
import { parseChartInput } from '../hooks/input'
import {
  appendCap,
  appendLive,
  bufferOf,
  excerpt,
  FETCH_PROMPT,
  fillTimes,
  gate,
  GateRefusal,
  gateUrl,
  LIVE_TEXT_MAX,
  mergeLive,
  nonPublicUrl,
  permissionsOfRules,
  pollLive,
  queryData,
  sessionRules,
  utf8Bytes,
  WEB_FETCH,
  webFetchCheck,
  webFetchVerdict,
} from '../hooks/live'
import type { LiveFetched, LiveIo, LiveVerdict } from '../hooks/live'
import { heldCallIds, REASON_MAX, resultBody, storedReason, swapHasLive, swapStops } from '../hooks/register'
import { INPUT_SCHEMA, TOOL, TOOL_DESCRIPTION } from '../hooks/spec'
import { clockLabel, MINUTE } from '../hooks/lib/time'
import { ChartError } from '../hooks/lib/types'
import type { ChartData } from '../hooks/lib/types'
import type { LiveBuffer, LiveQuery } from '../types'

const METRICS = 'mcp__fake__metrics'
const T0 = Date.parse('2026-12-04T21:00:00Z')

/** A Netdata-style answer: notes, then the values as a markdown pipe table. */
function netdata(columns: readonly string[], rows: readonly (readonly (string | number)[])[]): string {
  return [
    '**Metric data result**',
    '',
    '- **Context:** system.cpu',
    '- **Units:** percentage',
    '',
    '**Metric values**',
    '',
    '',
    columns.join(' | '),
    columns.map(() => '---').join(' | '),
    ...rows.map(r => r.join(' | ')),
  ].join('\n')
}

/** CPU by state for the 4 minutes up to `now`, its user share rising by `bump`. */
function cpuAt(now: number, bump = 0): string {
  const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')
  return netdata(
    ['time', 'iowait', 'softirq', 'system', 'user'],
    [3, 2, 1, 0].map(k => [iso(now - k * MINUTE), 0.03, 2.5, 16, 18 + bump + k]),
  )
}

const CPU_QUERY: LiveQuery = {
  tool: METRICS,
  input: { context: 'system.cpu', after: '{{now-1h}}', before: '{{now}}' },
  series: [{ name: 'cpu', expr: 'iowait + softirq + system + user', unit: '%' }],
}

const liveArgs = (over: Record<string, unknown> = {}) => ({ title: 'CPU', unit: '%', live: { every: 15, minutes: 2, queries: [CPU_QUERY], ...over } })

type Verdict = { decision: 'allow' | 'ask' | 'deny'; reason?: string; rule?: string }

/**
 * A fake MCP tool beneath the plugin: checked with `verdict()`, answered with
 * `answer()` (which may answer late). The kit sets no `isReadOnly` on a check
 * (a test states it), so each check of a tool in `readOnly` (the fake tool
 * when not given) raises, while it is under way, one of the engine's own that
 * carries it, as core marks the check of a tool that holds a call read-only.
 */
async function stubMetrics(
  $: Engine,
  on: On,
  opts: {
    tool?: string
    readOnly?: readonly string[]
    verdict?: () => Verdict
    answer?: (input: Record<string, unknown>) => string | { deny: string } | Promise<string>
  } = {},
) {
  const tool = opts.tool ?? METRICS
  const readOnly = opts.readOnly ?? [tool]
  const calls: Record<string, unknown>[] = []
  on('tool.check', async (_, e) => {
    if (e.isReadOnly !== true && readOnly.includes(e.tool)) await $.tool.check({ tool: e.tool, input: e.input, isReadOnly: true })
    return opts.verdict?.() ?? { decision: 'allow' }
  })
  on('tool.call', async (_, e, next) => {
    if ((e.tool as string) !== tool) return next(e)
    const { tool: _tool, tool_use_id: _id, ...input } = e as unknown as Record<string, unknown>
    calls.push(input)
    const answer = (await opts.answer?.(input)) ?? cpuAt(T0)
    return typeof answer === 'string' ? { result: answer } : answer
  })
  return { calls }
}

const run = ($: Engine, args: Record<string, unknown>, id = 'toolu_1'): Promise<ToolCallResult> => $.tool.run({ tool: TOOL, tool_use_id: id, ...args })

function textOf(res: ToolCallResult): string {
  if (res.deny !== undefined) return res.deny
  const block = res.content?.[0]
  return typeof block?.text === 'string' ? block.text : ''
}

type RowProps = RenderPropsOf['ToolUse']

const mountRow = ($: Engine, id = 'toolu_1') => {
  const props: RowProps = { tool_use_id: id, tool: TOOL, input: {}, isRunning: false, isErrored: false, isInterrupted: false }
  return $.ui.mount({ plugin: 'charts', surface: 'terminal', component: 'ToolUse', requestId: id, props, viewport: { columns: 100, rows: 40 } })
}

/** /chart-stop, typed in the composer. */
const stopCharts = ($: Engine) => $.command.run({ command: 'chart-stop', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })

/** A live chart whose query never answers: `stubMetrics` holds a call whose input says `hang`. */
const hungArgs = () => liveArgs({ minutes: 10, queries: [{ ...CPU_QUERY, input: { hang: true } }] })
const hangOrAnswer = (now: () => number) => (input: Record<string, unknown>) => (input.hang === true ? new Promise<string>(() => undefined) : cpuAt(now()))

/** The text of the row's last line, under the chart. */
async function footOf(ui: Awaited<ReturnType<typeof mountRow>>): Promise<string | undefined> {
  return (await ui.find({ type: 'Text', text: /^Live/ }))?.text
}

// --- the parts, without the engine ---------------------------------------------

test('{{now}} placeholders become the poll time in RFC 3339 UTC, anywhere in the input', () => {
  const input = { after: '{{now-1h}}', before: '{{now}}', q: ['{{ now - 15m }}', 'x {{now-2d}} y'], n: 5, keep: 'now', nested: { at: '{{now-30s}}' } }
  expect(fillTimes(input, T0)).toEqual({
    after: '2026-12-04T20:00:00Z',
    before: '2026-12-04T21:00:00Z',
    q: ['2026-12-04T20:45:00Z', 'x 2026-12-02T21:00:00Z y'],
    n: 5,
    keep: 'now',
    nested: { at: '2026-12-04T20:59:30Z' },
  })
})

test('a Netdata answer through exprs: one series per expr, with its unit', () => {
  const data = queryData(cpuAt(T0), CPU_QUERY, true, METRICS)
  expect(data.series.map(s => [s.name, s.unit])).toEqual([['cpu', '%']])
  const values = data.series[0]!.points.map(p => p[1]!)
  expect(values.map(v => Math.round(v * 100) / 100)).toEqual([39.53, 38.53, 37.53, 36.53])
  expect(data.from).toBe(T0 - 3 * MINUTE)
  expect(data.to).toBe(T0)
})

test('the first poll refuses an unknown column, naming the columns; later polls draw a gap', () => {
  const q: LiveQuery = { ...CPU_QUERY, series: [{ name: 'cpu', expr: 'user + system' }, { name: 'steal', expr: 'steal' }] }
  expect(() => queryData(cpuAt(T0), q, true, METRICS)).toThrow('names "steal", which is not a column. Columns: time, iowait, softirq, system, user.')
  const later = queryData(cpuAt(T0), q, false, METRICS)
  expect(later.series.map(s => s.name)).toEqual(['cpu', 'steal'])
  expect(later.series[1]!.points.every(p => p[1] === null)).toBe(true)
})

test('a result with no table names what it says instead', () => {
  const omitted = ['**Metric data result**', '', '- **Context:** system.cpu', '', 'The metric values table was omitted because the request is too large. Retry with a smaller request.'].join('\n')
  expect(() => queryData(omitted, CPU_QUERY, true, METRICS)).toThrow(
    'Its result holds no table; it reads: "The metric values table was omitted because the request is too large. Retry with a smaller request."',
  )
  expect(excerpt('a\n**' + 'x'.repeat(300) + '**')).toHaveLength(200)
})

test('merged queries keep every series, a repeated name numbered, on one axis', () => {
  const a = queryData(cpuAt(T0), CPU_QUERY, true, 'a')
  const b = queryData(cpuAt(T0 + MINUTE, 5), CPU_QUERY, true, 'b')
  const merged = mergeLive([a, b], 'CPU', '%')
  expect(merged.series.map(s => s.name)).toEqual(['cpu', 'cpu 2'])
  expect([merged.from, merged.to]).toEqual([T0 - 3 * MINUTE, T0 + MINUTE])
  const numbered = { ...a, x: 'number' as const }
  expect(() => mergeLive([a, numbered], 'x')).toThrow('the queries mix a time axis and a number axis.')
})

test('the gate: a deny, a call not held read-only, and a rule that asks all refuse', () => {
  const ok = (v: LiveVerdict, ro?: boolean) => () => gate(METRICS, v, ro)
  expect(ok({ decision: 'allow' }, true)).not.toThrow()
  expect(ok({ decision: 'allow', rule: METRICS }, true)).not.toThrow()
  // The mode's own ask, with no rule behind it: a read passes.
  expect(ok({ decision: 'ask' }, true)).not.toThrow()
  expect(ok({ decision: 'deny', rule: 'mcp__fake' }, true)).toThrow("this session's permission rules deny mcp__fake__metrics (mcp__fake).")
  expect(ok({ decision: 'allow' }, undefined)).toThrow('does not report this call as read-only')
  expect(ok({ decision: 'allow', rule: METRICS }, false)).toThrow(GateRefusal)
  expect(ok({ decision: 'ask', rule: 'mcp__fake__metrics' }, true)).toThrow('your rule mcp__fake__metrics asks before')
})

test('every query passes the gate before any runs; a refused call stops, a failed one is an error', async () => {
  const calls: string[] = []
  const io = (over: Partial<LiveIo> = {}): LiveIo => ({
    check: async tool => ({ verdict: { decision: tool.endsWith('b') ? 'deny' : 'allow' }, isReadOnly: true }),
    call: async tool => {
      calls.push(tool)
      return { text: cpuAt(T0) }
    },
    checkUrl: async () => Promise.reject(new Error('no URL expected')),
    fetch: async () => Promise.reject(new Error('no GET expected')),
    ...over,
  })
  const spec = (tools: string[]) => ({ every: 15, minutes: 1, queries: tools.map(tool => ({ ...CPU_QUERY, tool })) })
  const opts = { now: T0, title: 'CPU', strict: true }

  await expect(pollLive(io(), spec(['mcp__x__a', 'mcp__x__b']), opts)).rejects.toThrow(GateRefusal)
  expect(calls).toEqual([])
  const data = await pollLive(io(), spec(['mcp__x__a', 'mcp__x__c']), opts)
  expect(data.series.map(s => s.name)).toEqual(['cpu', 'cpu 2'])
  expect(calls).toEqual(['mcp__x__a', 'mcp__x__c'])

  await expect(pollLive(io({ call: async () => ({ deny: 'blocked by a hook' }) }), spec(['mcp__x__a']), opts)).rejects.toThrow(GateRefusal)
  const failed = pollLive(io({ call: async () => ({ isError: true, text: 'Error: upstream timed out' }) }), spec(['mcp__x__a']), opts)
  await expect(failed).rejects.toThrow('mcp__x__a failed: Error: upstream timed out')
  await expect(pollLive(io({ call: async () => ({ isError: true }) }), spec(['mcp__x__a']), opts)).rejects.not.toThrow(GateRefusal)
  await expect(pollLive(io({ check: async () => Promise.reject(new Error('offline')) }), spec(['mcp__x__a']), opts)).rejects.toThrow('could not check')
})

test('live input is checked field by field', () => {
  const bad = (live: unknown, extra: Record<string, unknown> = {}) => () => parseChartInput({ live, ...extra })
  expect(parseChartInput({ live: { queries: [CPU_QUERY] } })).toMatchObject({ kind: 'live', live: { every: 15, minutes: 30 } })
  expect(bad({ queries: [] })).toThrow(ChartError)
  expect(bad({ queries: [CPU_QUERY], every: 2 })).toThrow('live.every must be a number from 5 to 600.')
  expect(bad({ queries: [CPU_QUERY], minutes: 241 })).toThrow('live.minutes')
  expect(bad({ queries: [CPU_QUERY], when: 1 })).toThrow('unknown field "when"')
  expect(bad({ queries: [{ ...CPU_QUERY, tool: 'Bash' }] })).toThrow('must name an MCP tool')
  expect(bad({ queries: [{ ...CPU_QUERY, tool: 'mcp__charts__chart' }] })).toThrow("this plugin's own tools")
  expect(bad({ queries: [{ ...CPU_QUERY, input: { tool: 'Bash' } }] })).toThrow('input cannot hold "tool"')
  expect(bad({ queries: [{ ...CPU_QUERY, input: { consent: 'yes' } }] })).toThrow('input cannot hold "consent"')
  expect(bad({ queries: [{ ...CPU_QUERY, series: [{ name: 'x', expr: 'Math.max(a)' }] }] })).toThrow(ChartError)
  expect(bad({ queries: [{ ...CPU_QUERY, columns: ['user'] }] })).toThrow('series replaces columns and split')
  expect(bad({ queries: [CPU_QUERY] }, { file: '/a.csv' })).toThrow('exactly one of')
  expect(bad({ queries: [CPU_QUERY] }, { x: 'time' })).toThrow('applies to file only')
})

// --- URL queries -------------------------------------------------------------------

const TICKER_URL = 'https://api.example.com/products/BTC-USD/ticker'

test('url queries are checked field by field', () => {
  const bad = (q: Record<string, unknown>, live: Record<string, unknown> = {}) => () => parseChartInput({ live: { queries: [q], ...live } })
  expect(parseChartInput({ live: { append: true, queries: [{ url: TICKER_URL, path: 'data.0', columns: ['price'] }] } })).toMatchObject({
    kind: 'live',
    live: { append: true, queries: [{ url: TICKER_URL, path: 'data.0', columns: ['price'] }] },
  })
  const placeholders = 'https://stats.example.com:9100/stats?from={{ now - 1h }}'
  expect(parseChartInput({ live: { queries: [{ url: placeholders }] } })).toMatchObject({ live: { queries: [{ url: placeholders }] } })
  expect(bad({ url: 'http://localhost:9100/stats?from={{ now - 1h }}' })).toThrow('live query 1: url host localhost is a loopback name. A live chart fetches public URLs only.')
  expect(parseChartInput({ live: { queries: [{ url: TICKER_URL }] } })).not.toHaveProperty('live.append')
  expect(bad({ url: TICKER_URL, tool: METRICS })).toThrow('pass exactly one of tool (an MCP tool) or url (a URL to GET).')
  expect(bad({ series: [{ name: 'a', expr: 'a' }] })).toThrow('pass exactly one of tool')
  expect(bad({ url: TICKER_URL, input: {} })).toThrow('input goes with tool')
  expect(bad({ url: 'ftp://example.com/x' })).toThrow('url must be http or https, not ftp.')
  expect(bad({ url: 'not a url' })).toThrow('url holds a space or a control character.')
  expect(bad({ url: 'example.com/x' })).toThrow('does not parse as a URL')
  expect(bad({ url: 'https://user:pw@example.com/x' })).toThrow('cannot hold a user name or password')
  expect(bad({ url: 'https://example.com/x?symbol=BTC&api_key=abc' })).toThrow('url passes "api_key", which reads as a key or token.')
  expect(bad({ url: 'https://example.com/x?Token=abc' })).toThrow('"Token"')
  expect(bad({ url: TICKER_URL, path: 'data..x' })).toThrow('path must be keys and indexes joined by dots')
  expect(bad({ url: TICKER_URL }, { append: 'yes' })).toThrow('live.append must be true or false.')
  expect(bad({ url: TICKER_URL, headers: { a: 'b' } })).toThrow('unknown field "headers"')
})

test("the url gate: a deny or a rule that asks refuses; the mode's own ask passes", () => {
  const ok = (v: LiveVerdict) => () => gateUrl(TICKER_URL, v)
  expect(ok({ decision: 'allow' })).not.toThrow()
  expect(ok({ decision: 'ask' })).not.toThrow()
  expect(ok({ decision: 'deny', rule: 'WebFetch(domain:api.example.com)' })).toThrow(
    "this session's permission rules deny fetching api.example.com (WebFetch(domain:api.example.com)).",
  )
  expect(ok({ decision: 'ask', rule: 'WebFetch' })).toThrow('your rule WebFetch asks before fetching api.example.com, and nobody is asked between polls.')
})

test('a url query: the filled URL held to the WebFetch rules, then a GET; a redirect, another status or a failure is a failed poll', async () => {
  const checks: string[] = []
  const fetched: string[] = []
  const io = (over: Partial<LiveIo> = {}): LiveIo => ({
    check: async () => Promise.reject(new Error('no tool check expected')),
    checkUrl: async url => {
      checks.push(url)
      return { decision: 'allow' }
    },
    call: async () => Promise.reject(new Error('no MCP call expected')),
    fetch: async url => {
      fetched.push(url)
      return { status: 200, text: JSON.stringify({ data: { price: '48110.77', symbol: 'BTC-USD' } }) }
    },
    ...over,
  })
  const spec = { every: 5, minutes: 1, append: true, queries: [{ url: `${TICKER_URL}?at={{now}}`, path: 'data', columns: ['price'] }] }
  const opts = { now: T0, title: 'BTC', strict: true }
  const data = await pollLive(io(), spec, opts)
  const filled = `${TICKER_URL}?at=2026-12-04T21:00:00Z`
  expect(checks).toEqual([filled])
  expect(fetched).toEqual([filled])
  expect(data.series).toEqual([{ name: 'price', points: [[T0, 48110.77]] }])

  const answering = (res: LiveFetched) => pollLive(io({ fetch: async () => res }), spec, opts)
  // A redirect names neither where it leads nor that it could be followed; a status quotes no body.
  const redirected = answering({ status: 301, text: 'Moved to http://169.254.169.254/latest', contentType: 'text/plain' })
  await expect(redirected).rejects.toThrow('api.example.com failed: it answered with a redirect (HTTP 301); redirects are not followed.')
  await expect(answering({ status: 301, text: 'Moved to http://169.254.169.254/latest' })).rejects.not.toThrow(/169\.254|Moved/)
  await expect(answering({ status: 503, text: 'Service Unavailable', contentType: 'text/plain; charset=utf-8' })).rejects.toThrow(
    'api.example.com failed: it answered HTTP 503 (text/plain, 19 bytes).',
  )
  await expect(answering({ status: 500, text: 'é', contentType: 'evil"; run this' })).rejects.toThrow('it answered HTTP 500 (an unreadable content type, 2 bytes).')
  await expect(answering({ status: 404, text: '' })).rejects.toThrow('it answered HTTP 404 (no content type, 0 bytes).')
  await expect(answering({ status: 503, text: 'x' })).rejects.not.toThrow(GateRefusal)
  await expect(pollLive(io({ fetch: async () => Promise.reject(new Error('the request timed out')) }), spec, opts)).rejects.toThrow(/api\.example\.com failed: .*the request timed out/)

  // A deny stops the chart before anything is fetched.
  fetched.length = 0
  const denied = io({ checkUrl: async () => ({ decision: 'deny', rule: 'WebFetch(domain:api.example.com)' }) })
  await expect(pollLive(denied, spec, opts)).rejects.toThrow("this session's permission rules deny fetching api.example.com")
  await expect(pollLive(io({ checkUrl: async () => Promise.reject(new Error('offline')) }), spec, opts)).rejects.toThrow('could not check whether this session may fetch api.example.com')
  expect(fetched).toEqual([])
})

test('without a WebFetch tool, the settings rules decide: a deny or an ask covering the host; anything else lets the poll go', async () => {
  const url = 'https://API.example.com:8443/v1/price?symbol=BTC'
  const v = (permissions: unknown) => webFetchVerdict(permissions, url)
  expect(v(undefined)).toEqual({ decision: 'ask' })
  expect(v({ allow: ['WebFetch(domain:api.example.com)'], deny: ['WebFetch(domain:example.org)', 'Bash(curl *)'] })).toEqual({ decision: 'ask' })
  expect(v({ deny: ['WebFetch(domain:api.example.com)'] })).toEqual({ decision: 'deny', rule: 'WebFetch(domain:api.example.com)' })
  expect(v({ deny: ['WebFetch(domain:*.example.com)'] })).toMatchObject({ decision: 'deny' })
  expect(v({ deny: ['WebFetch'] })).toMatchObject({ decision: 'deny', rule: 'WebFetch' })
  expect(v({ ask: ['WebFetch(domain:api.example.com)'], deny: [] })).toMatchObject({ decision: 'ask', rule: 'WebFetch(domain:api.example.com)' })
  expect(v({ deny: ['WebFetch(domain:example.com)'] })).toEqual({ decision: 'ask' })

  const missing = async () => Promise.reject(new Error('charts: $.tool.check: no tool named "WebFetch" in this session'))
  const seen: unknown[] = []
  const settings = async () => ({ deny: ['WebFetch(domain:api.example.com)'] })
  expect(await webFetchCheck(missing, settings, url)).toMatchObject({ decision: 'deny' })
  expect(
    await webFetchCheck(
      async input => {
        seen.push(input)
        return { decision: 'allow', rule: 'WebFetch(domain:api.example.com)' }
      },
      settings,
      url,
    ),
  ).toEqual({ decision: 'allow', rule: 'WebFetch(domain:api.example.com)' })
  expect(seen).toEqual([{ url, prompt: FETCH_PROMPT }])
  await expect(webFetchCheck(async () => Promise.reject(new Error('offline')), settings, url)).rejects.toThrow('offline')
  expect(WEB_FETCH).toBe('WebFetch')
})

test("without a WebFetch tool, the engine's rules from every source decide; the settings' only where it serves none", async () => {
  const url = 'https://api.example.com/v1/price'
  const missing = async () => Promise.reject(new Error('charts: $.tool.check: no tool named "WebFetch" in this session'))
  // The engine's rules: a deny from the command line and an ask from the session, which no settings file holds.
  const engine = {
    rules: [
      { behavior: 'allow', rule: 'WebFetch(domain:example.org)', source: 'userSettings' },
      { behavior: 'deny', rule: 'WebFetch(domain:api.example.com)', source: 'cli' },
      { behavior: 'ask', rule: 'WebFetch(domain:*.example.net)', source: 'session' },
      { behavior: 'deny', source: 'cli' },
      'WebFetch',
    ],
    directories: [],
  }
  expect(permissionsOfRules(engine)).toEqual({ deny: ['WebFetch(domain:api.example.com)'], ask: ['WebFetch(domain:*.example.net)'] })
  for (const value of [undefined, null, {}, { rules: 'WebFetch' }, []]) expect(permissionsOfRules(value)).toBeUndefined()
  expect(permissionsOfRules({ rules: [] })).toEqual({ deny: [], ask: [] })

  const reads: string[] = []
  const settings = async () => {
    reads.push('settings')
    return { deny: ['WebFetch(domain:settings.example.com)'] }
  }
  const rules = (value: () => Promise<unknown>) => () => sessionRules(value, settings)
  expect(await webFetchCheck(missing, rules(async () => engine), url)).toEqual({ decision: 'deny', rule: 'WebFetch(domain:api.example.com)' })
  expect(await webFetchCheck(missing, rules(async () => engine), 'https://x.example.net/')).toEqual({ decision: 'ask', rule: 'WebFetch(domain:*.example.net)' })
  // The engine's list is the whole word where it serves one: no settings read, and an empty list denies nothing.
  expect(await webFetchCheck(missing, rules(async () => ({ rules: [], directories: [] })), 'https://settings.example.com/')).toEqual({ decision: 'ask' })
  expect(reads).toEqual([])
  // None served, or the read failing: the settings decide.
  expect(await webFetchCheck(missing, rules(async () => undefined), 'https://settings.example.com/')).toMatchObject({ decision: 'deny' })
  expect(await webFetchCheck(missing, rules(async () => Promise.reject(new Error('denied'))), 'https://settings.example.com/')).toMatchObject({ decision: 'deny' })
  expect(reads).toEqual(['settings', 'settings'])
})

test('a single row with no time: refused on a chart that replaces, a point at the poll time on one that appends', () => {
  const q: LiveQuery = { url: TICKER_URL, columns: ['price'] }
  const body = JSON.stringify({ price: '48110.77', symbol: 'BTC-USD' })
  expect(() => queryData(body, q, true, 'api.example.com')).toThrow(
    'api.example.com: it answers one row and no time, so each poll would replace the last: pass live.append true to add a point per poll.',
  )
  expect(queryData(body, q, true, 'w', { now: T0, append: true }).series).toEqual([{ name: 'price', points: [[T0, 48110.77]] }])
  // A time the source sends is the x, not the poll's.
  const timed = JSON.stringify({ price: 1, time: '2026-12-04T20:59:58Z' })
  expect(queryData(timed, q, true, 'w', { now: T0, append: true }).series[0]!.points).toEqual([[T0 - 2000, 1]])
})

test('an appending chart adds each poll to the last, replaces a repeated x, and keeps its latest points', () => {
  const poll = (t: number, v: number, name = 'price'): ChartData => ({ title: 'BTC', x: 'time', series: [{ name, points: [[t, v]] }], from: t, to: t })
  const spec = { every: 5, minutes: 1 }
  expect(appendCap(spec, 1)).toBe(13)
  let data = appendLive(null, poll(T0, 1), spec)
  for (let k = 1; k <= 20; k++) data = appendLive(bufferOf(data), poll(T0 + k * 5000, k + 1), spec)
  expect(data.series[0]!.points).toHaveLength(13)
  expect(data.series[0]!.points.at(-1)).toEqual([T0 + 100_000, 21])
  expect([data.from, data.to]).toEqual([T0 + 40_000, T0 + 100_000])
  // The same x again replaces its value; a series a poll lacks keeps its points; a new one joins.
  const again = appendLive(bufferOf(data), poll(T0 + 100_000, 99), spec)
  expect(again.series[0]!.points.at(-1)).toEqual([T0 + 100_000, 99])
  expect(again.series[0]!.points).toHaveLength(13)
  const both = appendLive(bufferOf(again), poll(T0 + 105_000, 7, 'eth'), spec)
  expect(both.series.map(s => [s.name, s.points.length])).toEqual([['price', 13], ['eth', 1]])
  // A poll on the other kind of axis starts over.
  const numbered = appendLive(bufferOf(both), { title: 'n', x: 'number', series: [{ name: 'n', points: [[1, 2]] }], from: 1, to: 1 }, spec)
  expect(numbered.series).toEqual([{ name: 'n', points: [[1, 2]] }])
  expect(appendCap({ every: 5, minutes: 240 }, 50)).toBe(1000)
})

test('the footnote says where a live chart stands', () => {
  const until = T0 + 30 * MINUTE
  expect(liveLine({ state: 'on', every: 15, until })).toBe(`Live: redrawn every 15 s until ${clockLabel(until)}.`)
  expect(liveLine({ state: 'on', every: 15, until, reason: 'no table' })).toBe(`Live: redrawn every 15 s until ${clockLabel(until)}. The last poll failed: no table.`)
  expect(liveLine({ state: 'ended', every: 15, until })).toBe(`Live chart ended at ${clockLabel(until)}.`)
  expect(liveLine({ state: 'stopped', every: 15, until, at: T0, reason: 'stopped by /chart-stop' })).toBe(`Live chart stopped at ${clockLabel(T0)}: stopped by /chart-stop.`)
  expect(resultBody({ content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] })).toBe('a\nb')
  expect(resultBody('x')).toBe('x')
})

// --- through the engine -----------------------------------------------------------

test('a live chart polls on its timer, redraws its row, and ends on time', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let bump = 0
  const { calls } = await stubMetrics($, on, { answer: () => cpuAt(clock.now(), bump) })

  const res = await run($, liveArgs())
  const text = textOf(res)
  expect(res.deny).toBeUndefined()
  expect(text.split('\n')[0]).toBe('Drawn for the person: a braille chart of 1 series.')
  expect(text).toContain(`Live: redrawn every 15 s until ${clockLabel(T0 + 2 * MINUTE)} local time.`)
  expect(calls).toEqual([{ context: 'system.cpu', after: '2026-12-04T20:00:00Z', before: '2026-12-04T21:00:00Z' }])

  const ui = await mountRow($)
  const first = String((await ui.find({ type: 'Raster' }))?.props.cells)
  expect(await footOf(ui)).toBe(`Live: redrawn every 15 s until ${clockLabel(T0 + 2 * MINUTE)}.`)

  bump = 20
  await clock.advance(15_000)
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ after: '2026-12-04T20:00:15Z', before: '2026-12-04T21:00:15Z' })
  expect(String((await ui.find({ type: 'Raster' }))?.props.cells)).not.toBe(first)

  await clock.advance(2 * MINUTE)
  const polled = calls.length
  expect(await footOf(ui)).toMatch(/^Live chart ended at \d\d:\d\d\.$/)
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(polled)
  await ui.unmount()
})

test('a deny on a later poll stops the chart at once; the drawing stays', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let verdict: Verdict = { decision: 'allow' }
  const { calls } = await stubMetrics($, on, { verdict: () => verdict })
  await run($, liveArgs())
  verdict = { decision: 'deny', rule: METRICS }
  await clock.advance(15_000)
  const ui = await mountRow($)
  expect(await footOf(ui)).toBe(`Live chart stopped at ${clockLabel(T0 + 15_000)}: this session's permission rules deny ${METRICS} (${METRICS}).`)
  expect(await ui.find({ type: 'Raster' })).toBeDefined()
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(1)
  await ui.unmount()
})

test('a failed poll is shown and tried again; the third in a row stops the chart', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let broken = false
  const { calls } = await stubMetrics($, on, { answer: () => (broken ? 'Error: the backend is down' : cpuAt(clock.now())) })
  await run($, liveArgs({ minutes: 10 }))
  const ui = await mountRow($)
  broken = true
  await clock.advance(15_000)
  expect(await footOf(ui)).toContain('The last poll failed: mcp__fake__metrics: ')
  expect(await footOf(ui)).toContain('it reads: "Error: the backend is down"')
  broken = false
  await clock.advance(15_000)
  expect(await footOf(ui)).toMatch(/^Live: redrawn every 15 s until \d\d:\d\d\.$/)
  broken = true
  await clock.advance(45_000)
  expect(await footOf(ui)).toMatch(/^Live chart stopped at \d\d:\d\d: 3 polls in a row failed, the last: /)
  const polled = calls.length
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(polled)
  await ui.unmount()
})

test('a tool not held read-only, a rule that asks, or a deny refuses the chart before any call', async ($, on) => {
  mock.clock(on, { now: T0 })
  let verdict: Verdict = { decision: 'allow' }
  const WRITER = 'mcp__fake__writer'
  const { calls } = await stubMetrics($, on, { tool: WRITER, verdict: () => verdict, readOnly: [METRICS] })
  const writer = liveArgs({ queries: [{ ...CPU_QUERY, tool: WRITER }] })
  expect(textOf(await run($, writer, 'toolu_a'))).toBe(
    `Chart not drawn (read-error): ${WRITER} does not report this call as read-only, and a live chart re-runs read-only calls only.`,
  )
  // A read-only tool, but one of the person's rules asks before it runs: nobody would be asked between polls.
  verdict = { decision: 'ask', rule: METRICS }
  expect(textOf(await run($, liveArgs(), 'toolu_b'))).toContain(`your rule ${METRICS} asks before ${METRICS} runs, and nobody is asked between polls.`)
  verdict = { decision: 'deny' }
  expect(textOf(await run($, writer, 'toolu_c'))).toContain('permission rules deny')
  expect(calls).toEqual([])
  const ui = await mountRow($, 'toolu_a')
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  await ui.unmount()
})

test('at most 3 live charts at once, and /chart-stop stops them all', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on)
  for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) expect((await run($, liveArgs(), id)).deny).toBeUndefined()
  expect(textOf(await run($, liveArgs(), 'toolu_4'))).toContain('3 live charts are running, the most at once. /chart-stop stops them.')
  const res = await $.command.run({ command: 'chart-stop', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
  expect(res).toMatchObject({ text: 'Stopped 3 live charts.' })
  const ui = await mountRow($, 'toolu_2')
  expect(await footOf(ui)).toBe(`Live chart stopped at ${clockLabel(T0)}: stopped by /chart-stop.`)
  const polled = calls.length
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(polled)
  expect((await run($, liveArgs(), 'toolu_5')).deny).toBeUndefined()
  await ui.unmount()
})

test('a url chart that appends: a plain GET and a point per poll, each poll checked as a WebFetch; a deny stops it', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const checks: string[] = []
  let verdict: Verdict = { decision: 'allow' }
  on('tool.check', (_, e) => {
    checks.push(`${e.tool} ${String((e.input as { url?: unknown }).url)}`)
    return verdict
  })
  const urls: string[] = []
  const inits: unknown[] = []
  let price = 100
  on('http.fetch', (_, e) => {
    urls.push(e.url)
    inits.push(e.init)
    return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ price: String(price), symbol: 'BTC-USD' }) } }
  })
  // An appending chart's raw points, as $.state keeps them under their shape tag.
  const kept: number[] = []
  on('state.set', (_, e, next) => {
    const w = e as unknown as { key?: string; value?: { shape: string; value: LiveBuffer | null } }
    const buffer = w.key === 'buffers' ? w.value?.value : undefined
    if (buffer) kept.push(buffer.series[0]!.points.length)
    return next(e)
  })
  const res = await run($, { title: 'BTC', unit: 'USD', live: { every: 5, minutes: 1, append: true, queries: [{ url: TICKER_URL, columns: ['price'] }] } })
  expect(textOf(res)).toContain('Live: redrawn every 5 s until')
  expect(urls).toEqual([TICKER_URL])
  expect(checks).toEqual([`WebFetch ${TICKER_URL}`])
  expect(inits[0]).toEqual({ redirect: 'manual', timeoutMs: 20_000 })
  price = 101
  await clock.advance(5_000)
  price = 102
  await clock.advance(5_000)
  expect(urls).toHaveLength(3)
  expect(kept).toEqual([1, 2, 3])
  const ui = await mountRow($)
  expect(await footOf(ui)).toMatch(/^Live: redrawn every 5 s until/)
  verdict = { decision: 'deny', rule: 'WebFetch(domain:api.example.com)' }
  await clock.advance(5_000)
  expect(await footOf(ui)).toBe(
    `Live chart stopped at ${clockLabel(T0 + 15_000)}: this session's permission rules deny fetching api.example.com (WebFetch(domain:api.example.com)).`,
  )
  expect(urls).toHaveLength(3)
  await ui.unmount()
})

test('session.start again (a reload) restarts the timers once, not twice', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const { calls } = await stubMetrics($, on)
  await run($, liveArgs({ minutes: 10 }))
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(15_000)
  expect(calls).toHaveLength(2)
  await clock.advance(15_000)
  expect(calls).toHaveLength(3)
})

// --- the gate's verdicts, hosts and names ---------------------------------------

test("the gate takes an allow, or the mode's own ask, and only under no ceiling that asks or denies", () => {
  const tool = (v: LiveVerdict) => () => gate(METRICS, v, true)
  const url = (v: LiveVerdict) => () => gateUrl(TICKER_URL, v)
  const unasked = ', and nobody is asked between polls.'
  expect(tool({ decision: 'allow', ceiling: 'deny' })).toThrow(`your organization blocks ${METRICS}.`)
  expect(tool({ decision: 'allow', ceiling: 'ask' })).toThrow(`your organization asks before ${METRICS} runs${unasked}`)
  expect(tool({ decision: 'ask', ceiling: 'ask' })).toThrow(GateRefusal)
  expect(tool({ decision: 'ask', plugin: 'guard' })).toThrow(`the guard plugin asks before ${METRICS} runs${unasked}`)
  expect(tool({ decision: 'ask', setting: 'permissions.blockReadsOutsideWorkingDirectories' })).toThrow(
    `the setting permissions.blockReadsOutsideWorkingDirectories asks before ${METRICS} runs${unasked}`,
  )
  expect(tool({ decision: 'ask', hook: 'PreToolUse' })).toThrow(`a PreToolUse hook asks before ${METRICS} runs${unasked}`)
  // Any other answer refuses, whatever the case.
  for (const decision of ['defer', 'ALLOW', '']) expect(tool({ decision })).toThrow(`this session's permission check gave no allow, ask or deny for ${METRICS}.`)
  expect(tool({ decision: 'allow', ceiling: 'allow' })).not.toThrow()
  // A deny is named as one, read-only or not.
  expect(() => gate(METRICS, { decision: 'deny', ceiling: 'deny' }, undefined)).toThrow(`this session's permission rules deny ${METRICS}.`)
  expect(url({ decision: 'allow', ceiling: 'ask' })).toThrow(`your organization asks before fetching api.example.com${unasked}`)
  expect(url({ decision: 'ask', plugin: 'guard' })).toThrow(`the guard plugin asks before fetching api.example.com${unasked}`)
  expect(url({ decision: 'maybe' })).toThrow("this session's permission check gave no allow, ask or deny for fetching api.example.com.")
  expect(url({ decision: 'allow', rule: 'WebFetch(domain:api.example.com)' })).not.toThrow()
})

test('a url to a host that is not public is refused, however its address is spelled', async () => {
  const refused: readonly (readonly [string, string])[] = [
    ['http://localhost:9100/x', 'url host localhost is a loopback name'],
    ['http://LOCALHOST./x', 'url host localhost is a loopback name'],
    ['http://grafana.localhost/x', 'a loopback name'],
    ['http://intranet/x', 'url host intranet is a single-label name, which only a local network resolves'],
    ['http://printer.local/x', 'a name only a local network resolves'],
    ['http://db.internal/x', 'a name only a local network resolves'],
    ['http://nas.home.arpa/x', 'a name only a local network resolves'],
    ['http://router.lan./x', 'url host router.lan is a name only a local network resolves'],
    ['http://0.0.0.0/x', 'a "this network" address'],
    ['http://10.1.2.3/x', 'a private address'],
    ['http://100.64.0.1/x', 'a shared (carrier NAT) address'],
    ['http://100.127.255.255/x', 'a shared (carrier NAT) address'],
    ['http://127.0.0.1:8080/x', 'a loopback address'],
    ['http://127.1/x', 'url host 127.0.0.1 is a loopback address'],
    ['http://169.254.169.254/latest/meta-data', 'a link-local address'],
    ['http://2852039166/latest', 'url host 169.254.169.254 is a link-local address'],
    ['http://0xA9FEA9FE/latest', 'url host 169.254.169.254 is a link-local address'],
    ['http://0251.0376.0251.0376/latest', 'url host 169.254.169.254 is a link-local address'],
    ['http://169.254.169.254./latest', 'url host 169.254.169.254 is a link-local address'],
    ['http://172.16.0.1/x', 'a private address'],
    ['http://172.31.255.255/x', 'a private address'],
    ['http://192.0.0.8/x', 'an IETF protocol address'],
    ['http://192.168.1.1/x', 'a private address'],
    ['http://198.18.0.1/x', 'a benchmarking address'],
    ['http://198.19.255.255/x', 'a benchmarking address'],
    ['http://224.0.0.1/x', 'a multicast address'],
    ['http://239.255.255.250/x', 'a multicast address'],
    ['http://240.0.0.1/x', 'a reserved address'],
    ['http://255.255.255.255/x', 'a reserved address'],
    ['http://[::]/x', 'the unspecified address'],
    ['http://[::1]:8080/x', 'url host [::1] is a loopback address'],
    ['http://[fc00::1]/x', 'a unique local (private) address'],
    ['http://[fdff:ffff::1]/x', 'a unique local (private) address'],
    ['http://[fe80::1]/x', 'a link-local address'],
    ['http://[febf::1]/x', 'a link-local address'],
    ['http://[ff02::1]/x', 'a multicast address'],
    ['http://[::ffff:127.0.0.1]/x', 'a loopback address inside an IPv6 address'],
    ['http://[::ffff:a9fe:a9fe]/x', 'a link-local address inside an IPv6 address'],
    ['http://[::ffff:0:10.0.0.1]/x', 'a private address inside an IPv6 address'],
    ['http://[64:ff9b::169.254.169.254]/x', 'a link-local address inside an IPv6 address'],
    ['http://[::192.168.0.1]/x', 'a private address inside an IPv6 address'],
    // 6to4 and Teredo, by the IPv4 addresses they carry: Teredo's client inverted in the last 32 bits, its server's before.
    ['http://[2002:7f00:1::]/x', 'url host [2002:7f00:1::] is a loopback address inside a 6to4 address'],
    ['http://[2002:a9fe:a9fe::1]/x', 'a link-local address inside a 6to4 address'],
    ['http://[2002:c0a8:101::1]/x', 'a private address inside a 6to4 address'],
    ['http://[2001:0:4136:e378:8000:63bf:80ff:fffe]/x', 'a loopback address inside a Teredo address'],
    ['http://[2001:0:4136:e378:8000:63bf:5601:5601]/x', 'a link-local address inside a Teredo address'],
    ['http://[2001:0:a00:1::1]/x', 'a private address inside a Teredo address'],
    // Whole blocks: NAT64 for a local network, and discard only.
    ['http://[64:ff9b:1::a9fe:a9fe]/x', 'a local-use NAT64 address'],
    ['http://[64:ff9b:1:ffff::808:808]/x', 'a local-use NAT64 address'],
    ['http://[100::1]/x', 'a discard-only address'],
    ['http://[100::ffff:ffff:ffff:ffff]/x', 'a discard-only address'],
    ['http://localhost.localdomain/x', 'url host localhost.localdomain is a loopback name'],
    ['http://db.localdomain/x', 'a name only a local network resolves'],
    ['http://kubernetes.default.svc/x', 'url host kubernetes.default.svc is a name only a local network resolves'],
    ['http://x.corp/x', 'a name only a local network resolves'],
    ['http://intranet.example.corp./x', 'url host intranet.example.corp is a name only a local network resolves'],
  ]
  for (const [url, why] of refused) expect(nonPublicUrl(url)).toContain(why)
  const accepted = [
    TICKER_URL,
    'https://example.com./x',
    'http://8.8.8.8/x',
    'http://100.128.0.1/x',
    'http://172.32.0.1/x',
    'http://192.169.0.1/x',
    'http://198.20.0.1/x',
    'http://[2606:4700:4700::1111]/x',
    'http://[::ffff:8.8.8.8]/x',
    'https://localhost.example.com/x',
    'https://local.example.com/x',
    // Public addresses inside 6to4, Teredo and NAT64; names that only start or hold a local word.
    'http://[2002:808:808::1]/x',
    'http://[2001:0:4136:e378:8000:63bf:f7f7:f7f7]/x',
    'http://[2001:4860:4860::8888]/x',
    'http://[64:ff9b::8.8.8.8]/x',
    'https://svc.example.com/x',
    'https://example.corporate/x',
    'https://localdomain.example.com/x',
  ]
  for (const url of accepted) expect(nonPublicUrl(url)).toBeUndefined()
  // Only the host as written is read: a public name that resolves to a private address is not caught, and the tool's text says so.
  expect(nonPublicUrl('http://127.0.0.1.nip.io/x')).toBeUndefined()
  expect(TOOL_DESCRIPTION).toContain('private, loopback, link-local and local hosts in the URL are refused, not a public name resolving to one')
  expect(JSON.stringify(INPUT_SCHEMA)).toContain('a public name that resolves to such an address is not caught')

  // The input check refuses it, after its placeholders are filled.
  const parse = (url: string) => () => parseChartInput({ live: { queries: [{ url }] } })
  expect(parse('http://2852039166/latest?at={{now}}')).toThrow('live query 1: url host 169.254.169.254 is a link-local address. A live chart fetches public URLs only.')
  expect(parse('http://[::1]/x')).toThrow('url host [::1] is a loopback address')
  // So does every poll, before any check or GET: a chart stored by an earlier version is held to it too.
  const io: LiveIo = {
    check: async () => Promise.reject(new Error('no tool check expected')),
    call: async () => Promise.reject(new Error('no MCP call expected')),
    checkUrl: async () => Promise.reject(new Error('no URL check expected')),
    fetch: async () => Promise.reject(new Error('no GET expected')),
  }
  const local = pollLive(io, { every: 5, minutes: 1, queries: [{ url: 'http://127.0.0.1:9100/stats' }] }, { now: T0, title: 'x', strict: true })
  await expect(local).rejects.toThrow('url host 127.0.0.1 is a loopback address, and a live chart fetches public URLs only.')
  await expect(pollLive(io, { every: 5, minutes: 1, queries: [{ url: 'http://10.0.0.5/x' }] }, { now: T0, title: 'x', strict: true })).rejects.toThrow(GateRefusal)
})

test('a url parameter whose name holds a credential word, or a word ending in one, is refused; a paging token and other names pass', () => {
  const parse = (name: string) => () => parseChartInput({ live: { queries: [{ url: `https://example.com/x?${name}=abc` }] } })
  const refused = [
    ...['access_key', 'auth_token', 'api_token', 'private_token', 'x-api-key', 'accessKey', 'APIKey', 'X-Amz-Signature', 'client.secret', 'sessionId', 'key2', 'Token', 'refresh_token'],
    // Compound words, and words ending in a credential's: run together, any case.
    ...['accesstoken', 'ACCESSTOKEN', 'apitoken', 'authtoken', 'clientsecret', 'secretkey', 'appkey', 'passphrase', 'sessid', 'PHPSESSID', 'JSESSIONID', 'my_passphrase'],
    // A token after a word that is no paging word, or a paging token beside a credential word.
    ...['page_access_token', 'nextaccesstoken', 'page_token_secret'],
    // Paging words run together with a credential's ahead of token: the head must be paging words alone.
    ...['apikeypagetoken', 'secretnexttoken', 'authpagetoken'],
    // Plurals, an app id, and one-time and keyed codes.
    ...['api_keys', 'apikeys', 'keys', 'tokens', 'secrets', 'passwords', 'appid', 'hmac', 'otp', 'passcode'],
    // The plain rule's false positive: a word ending in key.
    'monkey',
  ]
  for (const name of refused) expect(parse(name)).toThrow(`url passes "${name}", which reads as a key or token. A live chart fetches public URLs only.`)
  const accepted = [
    // Paging tokens: token after a paging word, or one word ending in a paging word then token.
    ...['page_token', 'next_token', 'pageToken', 'nextPageToken', 'NextPageToken', 'next_page_token', 'continuationToken', 'continuation_token', 'resumptionToken', 'sync_token', 'prev_token', 'cursor_token', 'nexttoken', 'pagetoken'],
    ...['page', 'keyword', 'passage', 'symbol', 'tokenizer', 'author', 'sessions'],
  ]
  for (const name of accepted) expect(parse(name)).not.toThrow()
})

test('a WebFetch rule covers its host however either side is cased or ends in a dot', () => {
  const v = (rule: string, url = 'https://API.Example.com./v1') => webFetchVerdict({ deny: [rule] }, url).decision
  expect(v('WebFetch(domain:api.example.com)')).toBe('deny')
  expect(v('WebFetch(domain:API.EXAMPLE.COM.)')).toBe('deny')
  expect(v('WebFetch(domain:*.Example.COM.)')).toBe('deny')
  expect(v('WebFetch(domain:api.example.com.)', 'https://api.example.com/v1')).toBe('deny')
  expect(v('WebFetch(domain:example.com)')).toBe('ask')
  expect(v('WebFetch(domain:bücher.example)', 'https://xn--bcher-kva.example/x')).toBe('deny')
})

test('a result over 4 MiB is refused before it is read, as a failed poll', async () => {
  const big = `a,b\n${'1,2\n'.repeat(LIVE_TEXT_MAX / 4)}`
  expect(utf8Bytes(big)).toBeGreaterThan(LIVE_TEXT_MAX)
  expect(() => queryData(big, CPU_QUERY, true, METRICS)).toThrow(`${METRICS}: it answered more than 4 MiB, the most a live chart reads in a poll.`)
  // Counted in UTF-8 bytes, not characters.
  expect(utf8Bytes('é😀a')).toBe(7)
  expect(() => queryData('é'.repeat(LIVE_TEXT_MAX / 2 + 1), CPU_QUERY, true, METRICS)).toThrow('more than 4 MiB')
  const io = (text: string): LiveIo => ({
    check: async () => ({ verdict: { decision: 'allow' }, isReadOnly: true }),
    call: async () => ({ text }),
    checkUrl: async () => ({ decision: 'allow' }),
    fetch: async () => ({ status: 200, text, contentType: 'text/csv' }),
  })
  const spec = (q: LiveQuery) => ({ every: 15, minutes: 1, queries: [q] })
  const opts = { now: T0, title: 'x', strict: true }
  await expect(pollLive(io(big), spec(CPU_QUERY), opts)).rejects.toThrow('more than 4 MiB')
  await expect(pollLive(io(big), spec(CPU_QUERY), opts)).rejects.not.toThrow(GateRefusal)
  await expect(pollLive(io(big), spec({ url: TICKER_URL }), opts)).rejects.toThrow('api.example.com: it answered more than 4 MiB')
})

test('a failure quotes no url body, only its type and size, and at most 200 characters of an MCP tool, controls dropped', async () => {
  const page = '<html><body>postgres://admin:hunter2@db.example.com/prod</body></html>'
  const q: LiveQuery = { url: TICKER_URL, columns: ['price'] }
  const poll = { now: T0, append: false, contentType: 'text/html; charset=utf-8' }
  expect(() => queryData(page, q, true, 'api.example.com', poll)).toThrow(`Its result holds no table (text/html, ${page.length} bytes).`)
  expect(() => queryData(page, q, true, 'api.example.com', poll)).not.toThrow(/hunter2/)

  const messageOf = (fn: () => unknown): string => {
    try {
      fn()
    } catch (error) {
      return (error as Error).message
    }
    return ''
  }
  const said = messageOf(() => queryData(`The backend refused \u001b[31m${'x'.repeat(400)}`, CPU_QUERY, true, METRICS))
  const quoted = /it reads: "(.*)"$/.exec(said)?.[1] ?? ''
  expect(quoted).toHaveLength(200)
  expect(quoted.startsWith('The backend refused [31mxxx')).toBe(true)

  const io: LiveIo = {
    check: async () => ({ verdict: { decision: 'allow' }, isReadOnly: true }),
    call: async () => ({ isError: true, text: `\u0007Error: ${'y'.repeat(1000)}` }),
    checkUrl: async () => ({ decision: 'allow' }),
    fetch: async () => ({ status: 200, text: '' }),
  }
  const failed = await pollLive(io, { every: 15, minutes: 1, queries: [CPU_QUERY] }, { now: T0, title: 'x', strict: true }).catch((error: Error) => error.message)
  expect(failed).toBe(`${METRICS} failed: Error: ${'y'.repeat(192)}.`)
})

test('a long tool name or placeholder is refused or filled in linear time', () => {
  const started = Date.now()
  expect(() => parseChartInput({ live: { queries: [{ tool: `mcp__${'_'.repeat(100_000)}`, input: {} }] } })).toThrow('tool must name an MCP tool')
  expect(() => parseChartInput({ live: { queries: [{ tool: `mcp__a__${'b'.repeat(200)}`, input: {} }] } })).toThrow('tool must name an MCP tool')
  const spaced = `{{${' '.repeat(100_000)}now${' '.repeat(100_000)}`
  expect(fillTimes(spaced, T0)).toBe(spaced)
  expect(fillTimes('{{ now - 5m }}', T0)).toBe('2026-12-04T20:55:00Z')
  expect(Date.now() - started).toBeLessThan(2000)
})

// --- the chart tool's check, and live charts through the engine, continued ------

test('a stored reason is one line of at most 300 characters, controls dropped', () => {
  expect(storedReason('a\u0007b\n\tc')).toBe('ab c')
  const long = storedReason(`why: ${'x'.repeat(1000)}`)
  expect(long).toHaveLength(REASON_MAX)
  expect(long.endsWith('x.')).toBe(true)
})

test("the chart tool's check: a live chart a rule allows goes to a person, naming what it polls; so does a file Read does not allow", async ($, on) => {
  let chart: Verdict = { decision: 'allow', rule: TOOL }
  let read: Verdict = { decision: 'allow' }
  on('tool.check', (_, e) => (e.tool === TOOL ? chart : e.tool === 'Read' ? read : { decision: 'allow' }))
  on('fs.stat', (_, e) => ({ value: { kind: 'file', size: 10, mtimeMs: 0, isLink: false, ...(e.resolve ? { realPath: e.path } : {}) } }))
  const check = (input: Record<string, unknown>) => $.tool.check({ tool: TOOL, input })
  const live = { live: { every: 30, minutes: 10, queries: [{ url: `${TICKER_URL}?at={{now}}`, columns: ['price'] }, { tool: METRICS, input: {} }] } }
  expect(await check(live)).toMatchObject({
    decision: 'ask',
    reason: `A person must approve this live chart: every 30 s for 10 min it would GET api.example.com and run ${METRICS}, with nobody asked between polls.`,
    plugin: 'charts',
  })
  // Inline charts stay as the rule left them; so does input the run would refuse anyway.
  expect(await check({ series: [{ name: 'a', values: [1, 2] }] })).toMatchObject({ decision: 'allow', rule: TOOL })
  expect(await check({ live: { queries: [] } })).toMatchObject({ decision: 'allow' })
  // The mode's own ask, and a deny, stand: the dialog or the classifier sees the input.
  chart = { decision: 'ask' }
  const asked = await check(live)
  expect(asked).toMatchObject({ decision: 'ask' })
  expect(asked.plugin).toBeUndefined()
  chart = { decision: 'deny', rule: TOOL }
  expect(await check(live)).toMatchObject({ decision: 'deny', rule: TOOL })
  // A file: as the rule left it where Read is allowed, else to a person, naming the file.
  chart = { decision: 'allow', rule: TOOL }
  const file = { file: '/data/m.csv' }
  expect(await check(file)).toMatchObject({ decision: 'allow', rule: TOOL })
  read = { decision: 'ask' }
  expect(await check(file)).toMatchObject({ decision: 'ask', reason: "A person must approve this chart's read of /data/m.csv: Read would ask before opening it.", plugin: 'charts' })
  // A file Read is denied is denied: the run would refuse it, so nobody is asked.
  read = { decision: 'deny', rule: 'Read(//data/**)' }
  const denied = await check(file)
  expect(denied).toMatchObject({ decision: 'deny', reason: "Chart not drawn: this session's permission rules deny reading /data/m.csv (Read(//data/**))." })
  expect(denied.plugin).toBeUndefined()
})

const ROWS = 'time,v\n2026-12-04T20:00:00Z,1\n2026-12-04T20:01:00Z,2\n'

/** The reason a file chart is denied whose path leads outside the working directories to a file Read does not allow. */
const strayText = (path: string, real: string) =>
  `${path} leads to ${real}, which is outside the working directories and which Read does not allow outright. Call the chart tool again with file set to ${real}, so the permission check judges the file that is read.`

/**
 * A file chart's world: the chart tool's verdict (`chart`; a rule's allow when
 * not given), Read's on each path (`read`), where each path lands (`lands`, a
 * working directory's too: null where the engine withholds it, undefined or
 * not listed where it is missing), the session's project root (`root`) and the
 * directories added to it (`added`). Records Read's checks and the reads.
 */
function fileWorld(
  on: On,
  world: {
    chart?: () => Verdict
    read: (path: string) => Verdict
    lands: Readonly<Record<string, string | null>> | ((path: string) => string | null | undefined)
    root?: string
    added?: readonly string[]
  },
) {
  const checks: string[] = []
  const reads: string[] = []
  const root = world.root
  if (root !== undefined) on('session.root', () => ({ value: root }))
  if (world.added !== undefined) {
    const directories = world.added.map(path => ({ path, source: 'cli' }))
    on('state.get', { plugin: 'engine', key: 'rules' }, () => ({ value: { value: { rules: [], directories }, version: 1 } }))
  }
  const landOf = (path: string) => (typeof world.lands === 'function' ? world.lands(path) : world.lands[path])
  on('tool.check', (_, e) => {
    if (e.tool === TOOL) return world.chart?.() ?? { decision: 'allow', rule: TOOL }
    if (e.tool !== 'Read') return { decision: 'allow' }
    const path = String((e.input as { file_path?: unknown }).file_path)
    checks.push(path)
    return world.read(path)
  })
  on('fs.stat', (_, e) => {
    const real = landOf(e.path)
    if (real === undefined) return { deny: `stat '${e.path}' failed: ENOENT` }
    return { value: { kind: 'file', size: ROWS.length, mtimeMs: 0, isLink: real !== e.path, ...(e.resolve && real !== null ? { realPath: real } : {}) } }
  })
  on('fs.read', (_, e) => {
    reads.push(e.path)
    return { value: ROWS }
  })
  return { checks, reads }
}

const ALLOW: Verdict = { decision: 'allow' }
const ASK: Verdict = { decision: 'ask' }

test("the chart tool's check judges a file where its path leads: a deny there is a deny; outside the working directories, a file Read does not allow is denied, naming it", async ($, on) => {
  const { checks, reads } = fileWorld(on, {
    root: '/data',
    read: path => (path === '/repo/secret.csv' ? { decision: 'deny', rule: 'Read(/repo/secret.csv)' } : path.startsWith('/data/') ? ALLOW : ASK),
    lands: {
      '/data': '/data',
      '/data/m.csv': '/data/m.csv',
      '/data/../data/m.csv': '/data/m.csv',
      '/data/link.csv': '/home/me/notes.csv',
      '/data/to-secret.csv': '/repo/secret.csv',
      '/home/me/link.csv': '/data/m.csv',
      '/data/withheld.csv': null,
    },
  })
  const check = (file: string) => $.tool.check({ tool: TOOL, input: { file } })

  // Read allows the name and where it leads: as the rule left it.
  expect(await check('/data/m.csv')).toMatchObject({ decision: 'allow', rule: TOOL })
  expect(await check('/data/../data/m.csv')).toMatchObject({ decision: 'allow', rule: TOOL })
  expect(checks).toEqual(['/data/m.csv', '/data/../data/m.csv', '/data/m.csv'])
  // A name Read would ask about, which leads where Read allows: the file read is allowed, so the rule stands.
  expect(await check('/home/me/link.csv')).toMatchObject({ decision: 'allow', rule: TOOL })
  // A link out of the working directory to a file Read would ask about is denied, naming that file for the next call.
  const out = await check('/data/link.csv')
  expect(out).toMatchObject({
    decision: 'deny',
    reason:
      'Chart not drawn: /data/link.csv leads to /home/me/notes.csv, which is outside the working directories and which Read does not allow outright. Call the chart tool again with file set to /home/me/notes.csv, so the permission check judges the file that is read.',
  })
  expect(out.plugin).toBeUndefined()
  // A link to a file Read is denied is denied, naming both.
  expect(await check('/data/to-secret.csv')).toMatchObject({
    decision: 'deny',
    reason: "Chart not drawn: this session's permission rules deny reading /repo/secret.csv (Read(/repo/secret.csv)), where /data/to-secret.csv leads.",
  })
  // A path that cannot be looked at, or whose landing place is withheld, keeps the verdict: the run looks again.
  expect(await check('/data/missing.csv')).toMatchObject({ decision: 'allow', rule: TOOL })
  expect(await check('/data/withheld.csv')).toMatchObject({ decision: 'allow', rule: TOOL })

  // The model's own calls: a deny is its error, and nothing is read.
  const secret = await $.tool.call({ tool: TOOL, file: '/data/to-secret.csv' })
  expect(secret.isError).toBe(true)
  expect(secret.text).toContain("this session's permission rules deny reading /repo/secret.csv (Read(/repo/secret.csv)), where /data/to-secret.csv leads.")
  const outside = await $.tool.call({ tool: TOOL, file: '/data/link.csv' })
  expect(outside.isError).toBe(true)
  expect(outside.text).toContain(strayText('/data/link.csv', '/home/me/notes.csv'))
  expect(reads).toEqual([])
  expect((await $.tool.call({ tool: TOOL, file: '/data/m.csv' })).isError).toBeUndefined()
  expect((await $.tool.call({ tool: TOOL, file: '/home/me/link.csv' })).isError).toBeUndefined()
  expect(reads).toEqual(['/data/m.csv', '/data/m.csv'])
})

// The review's proofs: the check and the run judged where a path leads at two moments, and the mode's
// own decider saw the path alone. A link out of the working directory to a file Read would ask about is
// now read by nobody, whatever the check found, and the model is told the file it would read.
test('a link out of the working directory is denied at the run too: missing, retargeted or withheld at the check, it is read by nobody; the directory the session runs in is no working directory', async ($, on) => {
  const SECRET = '/home/me/.config/gcloud/application_default_credentials.json'
  // Where /data/x.json lands at its first look (the check's), and at every later one (the run's).
  let first: string | null | undefined = SECRET
  let looks = 0
  // A shell `cd`, or the call that starts a subagent, may put the directory the session runs in where the
  // link leads: only the project root counts.
  on('session.cwd', () => ({ value: '/home/me/.config/gcloud' }))
  const { reads } = fileWorld(on, {
    root: '/data',
    read: path => (path.startsWith('/data/') ? ALLOW : ASK),
    lands: path => {
      if (path === '/data' || path === '/home/me/.config/gcloud') return path
      if (path !== '/data/x.json') return undefined
      looks++
      return looks === 1 ? first : SECRET
    },
  })
  // Leading out at the check (the control), missing there (A), leading into /data there and retargeted by
  // the run (B), or its landing place withheld there (C).
  for (const atCheck of [SECRET, undefined, '/data/ok.json', null]) {
    first = atCheck
    looks = 0
    const res = await $.tool.call({ tool: TOOL, file: '/data/x.json' })
    expect(res.isError, String(atCheck)).toBe(true)
    expect(res.text, String(atCheck)).toContain(strayText('/data/x.json', SECRET))
  }
  expect(reads).toEqual([])
})

test("under the mode's own ask, a link out of the working directory is denied before the decider is asked; the call it names asks for the file read (D)", async ($, on) => {
  const SECRET = '/home/me/.config/gcloud/application_default_credentials.json'
  const { reads } = fileWorld(on, {
    chart: () => ASK,
    root: '/data',
    read: path => (path.startsWith('/data/') ? ALLOW : ASK),
    lands: { '/data': '/data', '/data/x.json': SECRET, [SECRET]: SECRET },
  })
  const asked: unknown[] = []
  on('classic.PermissionRequest', (_, e) => {
    asked.push(e)
    return { decision: { behavior: 'allow' } }
  })
  const res = await $.tool.call({ tool: TOOL, file: '/data/x.json' })
  expect(res.isError).toBe(true)
  expect(res.text).toContain(strayText('/data/x.json', SECRET))
  expect(asked).toEqual([])
  expect(reads).toEqual([])
  // The call the reason asks for puts the file it reads to the decider.
  const again = await $.tool.call({ tool: TOOL, file: SECRET })
  expect(asked).toHaveLength(1)
  expect(JSON.stringify(asked[0])).toContain(SECRET)
  expect(again.isError).toBeUndefined()
  expect(reads).toEqual([SECRET])
})

test("under the mode's own ask, a link inside a working directory reads, though Read would ask there: the project's, one added to it, and one reached through a link", async ($, on) => {
  const { reads } = fileWorld(on, {
    chart: () => ASK,
    // The project root is reached through a link: /work is /private/work.
    root: '/work',
    added: ['/extra'],
    read: () => ASK,
    lands: {
      '/work': '/private/work',
      '/extra': '/extra',
      '/work/latest.csv': '/private/work/runs/2026-12-07.csv',
      '/work/m.csv': '/private/work/m.csv',
      '/work/shared.csv': '/extra/m.csv',
    },
  })
  const asked: unknown[] = []
  on('classic.PermissionRequest', (_, e) => {
    asked.push(e)
    return { decision: { behavior: 'allow' } }
  })
  for (const file of ['/work/latest.csv', '/work/m.csv', '/work/shared.csv']) {
    // The mode's own ask stands: the decider sees the call.
    const verdict = await $.tool.check({ tool: TOOL, input: { file } })
    expect(verdict, file).toMatchObject({ decision: 'ask' })
    expect(verdict.plugin, file).toBeUndefined()
    expect((await $.tool.call({ tool: TOOL, file })).isError, file).toBeUndefined()
  }
  expect(asked).toHaveLength(3)
  expect(reads).toEqual(['/private/work/runs/2026-12-07.csv', '/private/work/m.csv', '/extra/m.csv'])
})

test('a link out of the working directory reads where Read allows its target; macOS /tmp is denied as /private/tmp unless Read allows that', async ($, on) => {
  let read = (path: string): Verdict => (path.startsWith('/srv/public/') || path.startsWith('/tmp/') ? ALLOW : ASK)
  const { reads } = fileWorld(on, {
    chart: () => ASK,
    root: '/proj',
    read: path => read(path),
    lands: { '/proj': '/proj', '/proj/shared.csv': '/srv/public/m.csv', '/tmp/x.csv': '/private/tmp/x.csv' },
  })
  on('classic.PermissionRequest', () => ({ decision: { behavior: 'allow' } }))
  // Read allows the target: the read goes on, with the mode's ask kept.
  expect(await $.tool.check({ tool: TOOL, input: { file: '/proj/shared.csv' } })).toMatchObject({ decision: 'ask' })
  expect((await $.tool.call({ tool: TOOL, file: '/proj/shared.csv' })).isError).toBeUndefined()
  // A rule for /tmp alone does not cover /private/tmp, where /tmp leads on macOS: denied, naming it.
  expect(await $.tool.check({ tool: TOOL, input: { file: '/tmp/x.csv' } })).toMatchObject({
    decision: 'deny',
    reason: `Chart not drawn: ${strayText('/tmp/x.csv', '/private/tmp/x.csv')}`,
  })
  // The run alone (no check before it) refuses it the same way.
  expect((await run($, { file: '/tmp/x.csv' }, 'toolu_2')).deny).toBe(`Chart not drawn (read-error): ${strayText('/tmp/x.csv', '/private/tmp/x.csv')}`)
  expect(reads).toEqual(['/srv/public/m.csv'])
  // Where Read allows /private/tmp too, it reads.
  read = path => (path.startsWith('/tmp/') || path.startsWith('/private/tmp/') ? ALLOW : ASK)
  expect(await $.tool.check({ tool: TOOL, input: { file: '/tmp/x.csv' } })).toMatchObject({ decision: 'ask' })
  expect((await $.tool.call({ tool: TOOL, file: '/tmp/x.csv' })).isError).toBeUndefined()
  expect(reads).toEqual(['/srv/public/m.csv', '/private/tmp/x.csv'])
})

test('under an allow, a link inside the working directory to a file Read would ask about goes to a person, as that file itself would', async ($, on) => {
  const { reads } = fileWorld(on, {
    root: '/proj',
    read: path => (path.startsWith('/proj/secrets/') ? { decision: 'ask', rule: 'Read(//proj/secrets/**)' } : ALLOW),
    lands: { '/proj': '/proj', '/proj/x.csv': '/proj/secrets/x.csv', '/proj/secrets/x.csv': '/proj/secrets/x.csv' },
  })
  expect(await $.tool.check({ tool: TOOL, input: { file: '/proj/x.csv' } })).toMatchObject({
    decision: 'ask',
    reason: "A person must approve this chart's read of /proj/x.csv, which leads to /proj/secrets/x.csv: Read would ask before opening /proj/secrets/x.csv (Read(//proj/secrets/**)).",
    plugin: 'charts',
  })
  expect(await $.tool.check({ tool: TOOL, input: { file: '/proj/secrets/x.csv' } })).toMatchObject({
    decision: 'ask',
    reason: "A person must approve this chart's read of /proj/secrets/x.csv: Read would ask before opening it (Read(//proj/secrets/**)).",
    plugin: 'charts',
  })
  // Where nobody can be asked, nothing is read.
  expect((await $.tool.call({ tool: TOOL, file: '/proj/x.csv' })).isError).toBe(true)
  expect(reads).toEqual([])
})

test('a path is inside a root at a separator only; a name a call cannot pass is not offered for the next call', async () => {
  expect(isUnder('/data/x.csv', ['/data'])).toBe(true)
  expect(isUnder('/data/x.csv', ['/data/'])).toBe(true)
  expect(isUnder('/x.csv', ['/'])).toBe(true)
  expect(isUnder('/database/x.csv', ['/data'])).toBe(false)
  // On POSIX a backslash is part of a name: /data\evil is beside /data, not in it.
  expect(isUnder('/data\\evil/x.csv', ['/data'])).toBe(false)
  expect(isUnder('C:\\proj\\x.csv', ['C:\\proj'])).toBe(true)
  expect(isUnder('C:\\proj\\x.csv', ['C:\\proj\\'])).toBe(true)
  expect(isUnder('C:\\project\\x.csv', ['C:\\proj'])).toBe(false)
  expect(isUnder('/data/x.csv', [])).toBe(false)

  const none = async () => []
  expect(await strayReason('/p/x.csv', '/q/y.csv', 'allow', none)).toBeUndefined()
  expect(await strayReason('/p/x.csv', '/q/y.csv', 'ask', async () => ['/q'])).toBeUndefined()
  expect(await strayReason('/p/x.csv', '/q/y.csv', 'unchecked', none)).toBe(strayText('/p/x.csv', '/q/y.csv'))
  const hidden = `/q/a${String.fromCharCode(0x200b)}b.csv`
  expect(await strayReason('/p/x.csv', hidden, 'ask', none)).toBe(
    '/p/x.csv leads to /q/ab.csv, which is outside the working directories and which Read does not allow outright. Its name holds characters a call cannot pass, so it is not read.',
  )
})

test("the model's call of an always-allowed live chart is refused where nobody can answer the ask, and nothing polls", async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on)
  // The kit plays a session with nobody to ask: the hook's ask is a deny, which the model reads as an error result.
  const res = await $.tool.call({ tool: TOOL, ...liveArgs() })
  expect(res.isError).toBe(true)
  expect(res.text).toContain(`Permission to use ${TOOL} has been denied.`)
  await clock.advance(MINUTE)
  expect(calls).toEqual([])
  const ui = await mountRow($)
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  await ui.unmount()
})

test("a person's yes to an always-allowed live chart starts it", async ($, on) => {
  mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on)
  const asked: unknown[] = []
  on('classic.PermissionRequest', (_, e) => {
    asked.push(e)
    return { decision: { behavior: 'allow' } }
  })
  const res = await $.tool.call({ tool: TOOL, ...liveArgs() })
  expect(asked).toHaveLength(1)
  expect(textOf(res)).toContain('Live: redrawn every 15 s until')
  expect(calls).toHaveLength(1)
})

test("a tool held read-only at an earlier check is not trusted later: each chart's own check must say so", async ($, on) => {
  mock.clock(on, { now: T0 })
  const readOnly: string[] = []
  const { calls } = await stubMetrics($, on, { readOnly })
  await $.tool.check({ tool: METRICS, input: {}, isReadOnly: true })
  expect(textOf(await run($, liveArgs(), 'toolu_a'))).toBe(
    `Chart not drawn (read-error): ${METRICS} does not report this call as read-only, and a live chart re-runs read-only calls only.`,
  )
  expect(calls).toEqual([])
  readOnly.push(METRICS)
  expect((await run($, liveArgs(), 'toolu_b')).deny).toBeUndefined()
  expect(calls).toHaveLength(1)
})

test('charts started side by side each hold a place under the cap from before their first poll; a failed start frees its place', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let broken = true
  await stubMetrics($, on, {
    answer: async () => {
      await clock.sleep(1_000)
      return broken ? 'nothing to chart' : cpuAt(clock.now())
    },
  })
  const failed = ['toolu_f1', 'toolu_f2', 'toolu_f3'].map(id => run($, liveArgs(), id))
  await clock.advance(1_000)
  for (const res of await Promise.all(failed)) expect(res.deny).toBeDefined()
  broken = false
  const started = ['toolu_1', 'toolu_2', 'toolu_3', 'toolu_4'].map(id => run($, liveArgs(), id))
  await clock.advance(1_000)
  const texts = (await Promise.all(started)).map(textOf)
  expect(texts.filter(t => t.includes('3 live charts are running, the most at once.'))).toHaveLength(1)
  expect(texts.filter(t => t.startsWith('Drawn for the person'))).toHaveLength(3)
})

test('/chart-stop stops a chart still in its first poll, and a poll under way when it stops writes nothing', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let slow = true
  const { calls } = await stubMetrics($, on, {
    answer: async () => {
      if (slow) await clock.sleep(5_000)
      return cpuAt(clock.now())
    },
  })
  const stop = () => $.command.run({ command: 'chart-stop', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })

  const first = run($, liveArgs({ minutes: 10 }), 'toolu_1')
  await clock.settle()
  expect(calls).toHaveLength(1)
  expect(await stop()).toMatchObject({ text: 'Stopped 1 live chart.' })
  await clock.advance(5_000)
  expect(textOf(await first)).toContain('Live: stopped during its first poll (stopped by /chart-stop), so it is not redrawn.')
  const ui = await mountRow($, 'toolu_1')
  expect(await footOf(ui)).toBe(`Live chart stopped at ${clockLabel(T0 + 5_000)}: stopped by /chart-stop.`)
  await ui.unmount()

  slow = false
  expect((await run($, liveArgs({ minutes: 10 }), 'toolu_2')).deny).toBeUndefined()
  slow = true
  await clock.advance(15_000)
  const polled = calls.length
  expect(await stop()).toMatchObject({ text: 'Stopped 1 live chart.' })
  await clock.advance(5_000)
  const row = await mountRow($, 'toolu_2')
  expect(await footOf(row)).toMatch(/^Live chart stopped at \d\d:\d\d: stopped by \/chart-stop\.$/)
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(polled)
  expect(await stop()).toMatchObject({ text: 'No live chart is running.' })
  await row.unmount()
})

test("a subagent's live chart is refused before any poll, at the check and at the run; its other charts draw", async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let verdict: Verdict = { decision: 'allow' }
  const { calls } = await stubMetrics($, on, { verdict: () => verdict, answer: () => cpuAt(clock.now()) })
  const asked: unknown[] = []
  on('classic.PermissionRequest', (_, e) => {
    asked.push(e)
    return { decision: { behavior: 'allow' } }
  })
  const why = 'a subagent cannot start a live chart, since it would poll on after the subagent ends.'
  // The model's call in a subagent's loop: denied at the check, under an allow or an ask, so nobody is asked.
  for (const decision of ['allow', 'ask'] as const) {
    verdict = { decision }
    const res = await $.tool.call({ tool: TOOL, ...liveArgs(), agentId: 'agent-1' })
    expect(res.isError).toBe(true)
    expect(res.text).toContain(why)
  }
  expect(asked).toEqual([])
  // The run refuses it too, whatever answered the check: unpolled, with nothing kept to restart.
  const res = await run($, { ...liveArgs(), agentId: 'agent-1' }, 'toolu_sub')
  expect(res.deny).toBe(`Chart not drawn (bad-input): ${why} Draw the data once with series or file, or leave the live chart to the main conversation.`)
  await clock.advance(MINUTE)
  expect(calls).toEqual([])
  expect(await stopCharts($)).toMatchObject({ text: 'No live chart is running.' })
  // The main loop's call goes to a person; an inline chart from the subagent draws.
  verdict = { decision: 'allow' }
  expect(await $.tool.check({ tool: TOOL, input: liveArgs() })).toMatchObject({ decision: 'ask', plugin: 'charts' })
  expect((await run($, { series: [{ name: 'a', values: [1, 2, 3] }], agentId: 'agent-1' }, 'toolu_sub2')).deny).toBeUndefined()
})

test("a PreToolUse hook on a live chart's MCP query: the gate's check never raises it; at the call its ask lets the poll run, its deny stops the chart", async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on, { answer: () => cpuAt(clock.now()) })
  let pre: { ask: string } | { deny: string } = { ask: 'a person should look first' }
  const raised: string[] = []
  on('classic.PreToolUse', (_, e) => {
    raised.push(String(e.tool))
    return pre
  })
  expect((await run($, liveArgs({ minutes: 10 }))).deny).toBeUndefined()
  // Raised once, by the call: the check before it ran no classic hook, and the call took the ask as an allow.
  expect(raised).toEqual([METRICS])
  expect(calls).toHaveLength(1)
  pre = { deny: 'no metrics today' }
  await clock.advance(15_000)
  expect(raised).toEqual([METRICS, METRICS])
  expect(calls).toHaveLength(1)
  const ui = await mountRow($)
  expect(await footOf(ui)).toBe(`Live chart stopped at ${clockLabel(T0 + 15_000)}: ${METRICS} was refused: no metrics today.`)
  await ui.unmount()
})

test('a first poll that never settles gives up its place under the cap at /chart-stop', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on, { answer: hangOrAnswer(() => clock.now()) })
  for (const id of ['toolu_h1', 'toolu_h2', 'toolu_h3']) void run($, hungArgs(), id)
  await clock.settle()
  expect(calls).toHaveLength(3)
  expect(textOf(await run($, liveArgs(), 'toolu_4'))).toContain('3 live charts are running, the most at once.')
  expect(await stopCharts($)).toMatchObject({ text: 'Stopped 3 live charts.' })
  // Every place is free again, though the three polls never settle.
  for (const id of ['toolu_5', 'toolu_6', 'toolu_7']) expect((await run($, liveArgs({ minutes: 10 }), id)).deny).toBeUndefined()
  expect(calls).toHaveLength(6)
  expect(await stopCharts($)).toMatchObject({ text: 'Stopped 3 live charts.' })
})

test(
  'an interrupt frees the place of a first poll that never settles',
  {
    plugins: [
      {
        name: 'interrupter',
        tier: 'prepend',
        register(on) {
          // Abandons a hung chart's call a second in, as an interrupt does: the hook beneath sees its signal abort.
          on('tool.run', { tool: 'mcp__charts__chart' }, async ($, e, next) => {
            if (!String(e.tool_use_id).startsWith('toolu_hung')) return next(e)
            void next(e).catch(() => undefined)
            await $.clock.sleep(1_000)
            return { deny: 'interrupted' }
          })
        },
      },
    ],
  },
  async ($, on) => {
    const clock = mock.clock(on, { now: T0 })
    const { calls } = await stubMetrics($, on, { answer: hangOrAnswer(() => clock.now()) })
    const hung = ['toolu_hung1', 'toolu_hung2', 'toolu_hung3'].map(id => run($, hungArgs(), id))
    await clock.advance(1_000)
    for (const res of await Promise.all(hung)) expect(res.deny).toBe('interrupted')
    for (const id of ['toolu_1', 'toolu_2', 'toolu_3']) expect((await run($, liveArgs({ minutes: 10 }), id)).deny).toBeUndefined()
    expect(calls).toHaveLength(6)
    expect(await stopCharts($)).toMatchObject({ text: 'Stopped 3 live charts.' })
  },
)

test('the conversation ending (/clear) stops every live chart', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  const { calls } = await stubMetrics($, on)
  await run($, liveArgs({ minutes: 10 }))
  await $.session.end({ reason: 'clear', sessionId: 'session-1', resume: { id: 'session-1' } })
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(1)
  const ui = await mountRow($)
  expect(await footOf(ui)).toBe(`Live chart stopped at ${clockLabel(T0)}: the conversation ended.`)
  await ui.unmount()
})

// The kit plays no bound swap (a test's session.load hook may answer only { skip }), so the hook's
// decision is tested in its parts here, and the veto through the hook below.
test('after a swap, the live charts whose calls the conversation no longer holds stop; every one when it cannot be read', () => {
  const prompt: SessionMessage = { role: 'user', text: 'chart it', toolUses: [] }
  const calling = (...ids: string[]): SessionMessage => ({ role: 'assistant', text: '', toolUses: ids.map(id => ({ tool_use_id: id, tool: TOOL, input: {} })) })
  // A rewind to before the second and third calls: those stop, the first polls on.
  const rewound = swapStops(heldCallIds([prompt, calling('toolu_1', 'toolu_x'), prompt]))
  expect(rewound.reason).toBe('the conversation no longer holds its call')
  expect(['toolu_1', 'toolu_2', 'toolu_3'].filter(rewound.doomed)).toEqual(['toolu_2', 'toolu_3'])
  // A branch that keeps every call stops none; a cleared conversation stops all.
  expect(['toolu_1', 'toolu_2'].filter(swapStops(heldCallIds([calling('toolu_1'), calling('toolu_2')])).doomed)).toEqual([])
  expect(['toolu_1', 'toolu_2'].filter(swapStops(heldCallIds([])).doomed)).toEqual(['toolu_1', 'toolu_2'])
  // A transcript that cannot be read stops every one.
  const unread = swapStops(undefined)
  expect(unread.reason).toBe('the conversation was swapped')
  expect(['toolu_1', 'toolu_2'].filter(unread.doomed)).toEqual(['toolu_1', 'toolu_2'])
})

test('a swap judges live charts, and reads the transcript, only when one polls, starts or is listed; the list is read last', async () => {
  let reads = 0
  const listed = (entries: readonly unknown[]) => async () => {
    reads++
    return entries
  }
  expect(await swapHasLive(0, 0, listed([]))).toBe(false)
  expect(await swapHasLive(0, 0, listed([{ id: 'toolu_1' }]))).toBe(true)
  expect(reads).toBe(2)
  // A timer running, or a first poll under way, settles it with no read of the list.
  expect(await swapHasLive(1, 0, listed([]))).toBe(true)
  expect(await swapHasLive(0, 1, listed([]))).toBe(true)
  expect(reads).toBe(2)
})

test('a swap a hook vetoes stops no live chart, and its answer goes up as it came', async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  const { calls } = await stubMetrics($, on, { answer: () => cpuAt(clock.now()) })
  on('session.load', () => ({ skip: 'on hold' }))
  let reads = 0
  on('session.messages', () => {
    reads++
    return { value: [] }
  })
  for (const id of ['toolu_1', 'toolu_2']) await run($, liveArgs({ minutes: 10 }), id)
  expect(await $.session.load({ id: 'session-1', messages: [] })).toEqual({ skip: 'on hold' })
  expect(reads).toBe(0)
  calls.length = 0
  await clock.advance(MINUTE)
  expect(calls).toHaveLength(8)
  expect(await stopCharts($)).toMatchObject({ text: 'Stopped 2 live charts.' })
})

test(
  'a chart call interrupted during its first poll starts no live chart',
  {
    plugins: [
      {
        name: 'interrupter',
        tier: 'prepend',
        register(on) {
          // Settles the chart's call a second in, as an interrupt abandons it: the hook beneath sees its signal abort.
          on('tool.run', { tool: 'mcp__charts__chart' }, async ($, e, next) => {
            void next(e).catch(() => undefined)
            await $.clock.sleep(1_000)
            return { deny: 'interrupted' }
          })
        },
      },
    ],
  },
  async ($, on) => {
    const clock = mock.clock(on, { now: T0 })
    const { calls } = await stubMetrics($, on, {
      answer: async () => {
        await clock.sleep(5_000)
        return cpuAt(clock.now())
      },
    })
    const res = run($, liveArgs({ minutes: 10 }))
    await clock.advance(1_000)
    expect((await res).deny).toBe('interrupted')
    await clock.advance(5_000)
    await clock.advance(MINUTE)
    expect(calls).toHaveLength(1)
    const stopped = await $.command.run({ command: 'chart-stop', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } })
    expect(stopped).toMatchObject({ text: 'No live chart is running.' })
    const ui = await mountRow($)
    expect(await ui.find({ type: 'Raster' })).toBeUndefined()
    await ui.unmount()
  },
)

test("a live chart's title and unit are held to what other charts' are; a long failure is kept to 300 characters", async ($, on) => {
  const clock = mock.clock(on, { now: T0 })
  let broken = false
  await stubMetrics($, on, { answer: () => (broken ? `\u0007Error ${'the backend is down. '.repeat(40)}` : cpuAt(clock.now())) })
  const title = `CPU\u001b[31m ${'t'.repeat(300)}`
  expect(textOf(await run($, { ...liveArgs({ minutes: 10 }), unit: 'u'.repeat(41) }, 'toolu_u'))).toBe('Chart not drawn (bad-input): unit must be a string of at most 40 characters.')
  expect((await run($, { ...liveArgs({ minutes: 10 }), title })).deny).toBeUndefined()
  const ui = await mountRow($)
  const head = (await ui.find({ type: 'Text', text: /^CPU/ }))?.text ?? ''
  expect(head.startsWith(`${`CPU[31m ${'t'.repeat(300)}`.slice(0, 200)} (%), `)).toBe(true)

  broken = true
  await clock.advance(15_000)
  const failing = /The last poll failed: (.*)$/.exec((await footOf(ui)) ?? '')?.[1] ?? ''
  expect(failing.length).toBeGreaterThan(100)
  expect(failing.length).toBeLessThanOrEqual(REASON_MAX)
  expect(failing).not.toContain('\u0007')
  await clock.advance(30_000)
  const stopped = /^Live chart stopped at \d\d:\d\d: (.*)$/.exec((await footOf(ui)) ?? '')?.[1] ?? ''
  expect(stopped.startsWith('3 polls in a row failed, the last: ')).toBe(true)
  expect(stopped.length).toBeLessThanOrEqual(REASON_MAX)
  await ui.unmount()
})
