// A live chart's data: its queries, re-run on every poll. A query is an MCP
// tool and its input, or a URL fetched with a plain GET. Each query is
// checked against the session's permission rules before any runs, runs, and
// its text is read as a table (a markdown pipe table, CSV, TSV or JSON, or
// the JSON at its `path`), optionally through per-row expressions. The
// queries' series are merged into one chart, which replaces the last poll's
// whole, or, on an appending chart, adds to the points of the polls before.
//
// The gate, on every poll and before any query runs (refusalOf), reads a
// `$.tool.check` of the query: a deny refuses; so does any answer but allow,
// ask or deny, and an organization ceiling of ask or deny; the tool must say
// the call is read-only (an MCP tool's word is its server's); an ask that a
// rule, a plugin's tool.check hook or a setting's own check made refuses too,
// since that ask is meant for a person and nobody is asked between polls. A
// mode's own ask passes for a read: the chart call that started the polls
// was reviewed with its queries in its input. A rule or a mode that allows
// the chart tool outright cannot skip that review: register.tsx's tool.check
// hook puts every live chart to a person then.
// Classic (settings) hooks: a `$.tool.check` query runs none and asks no
// classifier, so its verdict never names a classic hook, and a PreToolUse
// guard never sees the gate's check. A URL's GET is no tool call, so a
// PreToolUse guard on WebFetch never sees it at all. An MCP query's
// `$.tool.call` does raise PreToolUse: a deny there refuses the poll and
// stops the chart, but an ask there becomes an allow, as every ask on a
// plugin's `$.tool.call` does, and the poll runs. refusalOf keeps a branch
// for a classic hook's ask should a check's verdict ever name one.
// A URL is held to the session's WebFetch rules, since `$.http.fetch` heeds
// none (only the organization's web-fetch policy): asked of a WebFetch tool
// where the session has one, else read from its rules (sessionRules). Its
// host must be a public one (nonPublicHost). It is a read by construction: a
// GET with no headers and no body, which follows no redirect to a host the
// check never saw.
import type { LiveBuffer, LiveQuery, LiveSpec } from '../types'
import { MAX_INLINE_POINTS, MAX_INPUT_SERIES, deriveTable, inlineChart, parseJsonAt, parseMarkdownTables, parseTableText, stampTime, tableToChart, xColumnOf } from './lib/data'
import type { Table } from './lib/data'
import { compileExpr } from './lib/expr'
import { stripControls } from './lib/text'
import { DAY, HOUR, MINUTE, SECOND, toRfc3339 } from './lib/time'
import { ChartError, describeError, toChartError } from './lib/types'
import type { ChartData, Point, Series } from './lib/types'

/**
 * The session's verdict on a call, as `$.tool.check` answers it: the
 * decision, and what stands behind it. `decision` is read as a string, since a
 * hook may answer anything; only allow and a mode's own ask let a poll run.
 */
export type LiveVerdict = {
  readonly decision: string
  readonly reason?: string
  /** The settings rule that decided. */
  readonly rule?: string
  /**
   * The classic hook event whose ask it is. A `$.tool.check` query runs no
   * classic hook, so the gate's verdicts never carry it; refusalOf reads it
   * all the same, should one ever do.
   */
  readonly hook?: string
  /** The option whose own check asked. */
  readonly setting?: string
  /** The plugin whose hook made the ask. */
  readonly plugin?: string
  /** The most the organization lets the call reach: `ask`, or `deny` for a blocked tool. */
  readonly ceiling?: string
}

/** What a call came to: a refusal, or the text the model would read and whether the tool reported an error, with a URL body's content type. */
export type LiveOutcome = {
  readonly deny?: string
  readonly text?: string
  readonly isError?: boolean
  readonly contentType?: string
}

/** What a GET came to: its status, body and content type. */
export type LiveFetched = { readonly status: number; readonly text: string; readonly contentType?: string }

/** What polling needs from `$`: the session's verdict on a call (and whether the tool says it is read-only), the call, its WebFetch rules' verdict on a URL, and a GET. */
export type LiveIo = {
  readonly check: (tool: string, input: Readonly<Record<string, unknown>>) => Promise<{ readonly verdict: LiveVerdict; readonly isReadOnly?: boolean }>
  readonly call: (tool: string, input: Readonly<Record<string, unknown>>) => Promise<LiveOutcome>
  readonly checkUrl: (url: string) => Promise<LiveVerdict>
  readonly fetch: (url: string) => Promise<LiveFetched>
}

/** A refusal by the gate: the chart stops at once, where a failed poll is tried again. */
export class GateRefusal extends ChartError {
  constructor(message: string) {
    super('read-error', message)
  }
}

/** The built-in tool whose permission rules a URL query is held to, and the prompt a check of it carries. */
export const WEB_FETCH = 'WebFetch'
export const FETCH_PROMPT = 'Read the numbers in this response for a live chart.'

/** Points an appending chart keeps, across all its series. */
export const APPEND_POINTS_MAX = 50_000
/** The most one query's result may hold, in UTF-8 bytes, to be read at all: the engine's own cap on a GET's body. */
export const LIVE_TEXT_MAX = 4 * 1024 * 1024
/** Characters of a tool's own text a failure quotes, and of a refusal's reason. */
export const QUOTE_MAX = 200

// The first `\s*` after `now` sits inside the group, so a run of spaces is tried once, not twice over.
const NOW = /\{\{\s*now(?:\s*-\s*(\d{1,6})\s*([smhd]))?\s*\}\}/g
const UNIT_MS: Readonly<Record<string, number>> = { s: SECOND, m: MINUTE, h: HOUR, d: DAY }

/** `value` with every `{{now}}` or `{{now-15m}}` (s, m, h, d) in its strings replaced by that instant in RFC 3339 UTC. */
export function fillTimes(value: unknown, nowMs: number, depth = 0): unknown {
  if (typeof value === 'string') {
    return value.replace(NOW, (_all, n: string | undefined, u: string | undefined) => toRfc3339(nowMs - (n === undefined ? 0 : Number(n) * UNIT_MS[u!]!)))
  }
  if (depth > 30 || typeof value !== 'object' || value === null) return value
  if (Array.isArray(value)) return value.map(v => fillTimes(v, nowMs, depth + 1))
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillTimes(v, nowMs, depth + 1)]))
}

/** A query on one poll: its tool and filled input, or its filled URL. */
type Target =
  | { readonly kind: 'tool'; readonly tool: string; readonly input: Readonly<Record<string, unknown>> }
  | { readonly kind: 'url'; readonly url: string }

function targetOf(q: LiveQuery, now: number): Target {
  if (q.url !== undefined) return { kind: 'url', url: String(fillTimes(q.url, now)) }
  return { kind: 'tool', tool: q.tool, input: fillTimes(q.input, now) as Readonly<Record<string, unknown>> }
}

/** A query's name in a message: its tool, or its URL's host. */
export function labelOf(q: LiveQuery): string {
  return q.url !== undefined ? hostOf(q.url) : q.tool
}

/**
 * What a live chart would poll, for the person asked to approve it: every
 * URL's host (as the URL parser normalized it) and every MCP tool, how often
 * and for how long. Where nobody can be asked it is the model's error.
 */
export function describeLive(spec: LiveSpec): string {
  const hosts = [...new Set(spec.queries.flatMap(q => (q.url !== undefined ? [hostOf(String(fillTimes(q.url, 0)))] : [])))]
  const tools = [...new Set(spec.queries.flatMap(q => (q.tool !== undefined ? [q.tool] : [])))]
  const what = [...(hosts.length > 0 ? [`GET ${hosts.join(', ')}`] : []), ...(tools.length > 0 ? [`run ${tools.join(', ')}`] : [])].join(' and ')
  return `A person must approve this live chart: every ${spec.every} s for ${spec.minutes} min it would ${what}, with nobody asked between polls.`
}

/**
 * One poll: every query through the gate, then every query run at once, each
 * result read as a chart, merged. `strict` (the first poll) refuses an
 * expression that names a column the result lacks; later polls draw a gap.
 * Throws GateRefusal for a refusal, ChartError otherwise.
 */
export async function pollLive(io: LiveIo, spec: LiveSpec, opts: { readonly now: number; readonly title: string; readonly unit?: string; readonly strict: boolean }): Promise<ChartData> {
  const targets = spec.queries.map(q => targetOf(q, opts.now))
  for (const t of targets) {
    try {
      if (t.kind === 'url') {
        const local = nonPublicUrl(t.url)
        if (local !== undefined) throw new GateRefusal(`${local}, and a live chart fetches public URLs only.`)
        gateUrl(t.url, await io.checkUrl(t.url))
        continue
      }
      const checked = await io.check(t.tool, t.input)
      gate(t.tool, checked.verdict, checked.isReadOnly)
    } catch (error) {
      if (error instanceof GateRefusal) throw error
      throw new GateRefusal(`could not check whether this session may ${t.kind === 'url' ? `fetch ${hostOf(t.url)}` : `run ${t.tool}`}: ${describeError(error)}`)
    }
  }
  const outcomes = await Promise.all(
    targets.map(t =>
      t.kind === 'url' ? fetchOutcome(io, t.url) : io.call(t.tool, t.input).catch((error: unknown): LiveOutcome => ({ isError: true, text: describeError(error) })),
    ),
  )
  const parts = outcomes.map((o, i) => {
    const q = spec.queries[i]!
    const where = spec.queries.length > 1 ? `query ${i + 1} (${labelOf(q)})` : labelOf(q)
    if (o.deny !== undefined) throw new GateRefusal(`${where} was refused: ${oneLine(o.deny)}`)
    if (o.isError) throw new ChartError('read-error', `${where} failed: ${excerpt(o.text ?? '') || 'no reason given.'}`)
    return queryData(o.text ?? '', q, opts.strict, where, { now: opts.now, append: spec.append === true, ...(o.contentType !== undefined ? { contentType: o.contentType } : {}) })
  })
  return mergeLive(parts, opts.title, opts.unit)
}

/**
 * Why `verdict` keeps a poll from doing what `denied` and `before` name (as
 * "deny X" and "asks before X") with nobody asked, or undefined when it lets
 * it: a deny; any answer but allow, ask or deny; an organization ceiling of
 * ask or deny; and an ask a rule, a plugin's hook or a setting's own check
 * made, or a classic hook's (which a `$.tool.check` verdict never carries).
 * A mode's own ask (none of those behind it) passes.
 */
function refusalOf(verdict: LiveVerdict, denied: string, before: string): string | undefined {
  const name = (text: string) => clip(stripControls(text).trim(), 120)
  const decision = verdict.decision
  if (decision === 'deny') return `this session's permission rules deny ${denied}${verdict.rule ? ` (${name(verdict.rule)})` : ''}.`
  if (decision !== 'allow' && decision !== 'ask') return `this session's permission check gave no allow, ask or deny for ${denied}.`
  const unasked = ', and nobody is asked between polls.'
  if (verdict.ceiling === 'deny') return `your organization blocks ${denied}.`
  if (verdict.ceiling === 'ask') return `your organization asks before ${before}${unasked}`
  if (decision === 'allow') return undefined
  if (verdict.rule !== undefined) return `your rule ${name(verdict.rule)} asks before ${before}${unasked}`
  if (verdict.plugin !== undefined) return `the ${name(verdict.plugin)} plugin asks before ${before}${unasked}`
  if (verdict.setting !== undefined) return `the setting ${name(verdict.setting)} asks before ${before}${unasked}`
  if (verdict.hook !== undefined) return `a ${name(verdict.hook)} hook asks before ${before}${unasked}`
  return undefined
}

/** Throws GateRefusal unless the session may run `tool` with nobody asked, as a read. */
export function gate(tool: string, verdict: LiveVerdict, isReadOnly: boolean | undefined): void {
  const refused = refusalOf(verdict, tool, `${tool} runs`)
  if (verdict.decision !== 'deny' && isReadOnly !== true) throw new GateRefusal(`${tool} does not report this call as read-only, and a live chart re-runs read-only calls only.`)
  if (refused !== undefined) throw new GateRefusal(refused)
}

/**
 * The deny and ask rules in the engine's `rules` value (`{ rules: [{
 * behavior, rule, source }] }`: every source's, the settings files, managed
 * policy, the command line and the session's own), shaped as settings hold
 * them for webFetchVerdict. Undefined when the value has no such list: the
 * engine serves none, keeps them on another machine, or they are too large.
 */
export function permissionsOfRules(value: unknown): { readonly deny: readonly string[]; readonly ask: readonly string[] } | undefined {
  const rules = typeof value === 'object' && value !== null ? (value as { rules?: unknown }).rules : undefined
  if (!Array.isArray(rules)) return undefined
  const deny: string[] = []
  const ask: string[] = []
  for (const entry of rules) {
    if (typeof entry !== 'object' || entry === null) continue
    const { behavior, rule } = entry as { behavior?: unknown; rule?: unknown }
    if (typeof rule !== 'string') continue
    if (behavior === 'deny') deny.push(rule)
    else if (behavior === 'ask') ask.push(rule)
  }
  return { deny, ask }
}

/**
 * The session's rules for webFetchVerdict: the engine's (`engineRules`, its
 * `rules` value), which hold every source's; else, where it serves none or
 * the read fails, the merged settings' `permissions` (`settings`), which lack
 * the command line's and the session's.
 */
export async function sessionRules(engineRules: () => Promise<unknown>, settings: () => Promise<unknown>): Promise<unknown> {
  try {
    const rules = permissionsOfRules(await engineRules())
    if (rules !== undefined) return rules
  } catch {
    // The settings' rules decide then.
  }
  return settings()
}

/**
 * The session's WebFetch verdict on `url`: its own, from `check` (a
 * `$.tool.check` of WebFetch), where it has a WebFetch tool; else, where the
 * session runs without one (it fetches through a subagent), what its rules
 * say (`permissions`, read by sessionRules; webFetchVerdict).
 */
export async function webFetchCheck(
  check: (input: Readonly<Record<string, unknown>>) => Promise<LiveVerdict>,
  permissions: () => Promise<unknown>,
  url: string,
): Promise<LiveVerdict> {
  try {
    return await check({ url, prompt: FETCH_PROMPT })
  } catch (error) {
    if (!/no tool named/i.test(describeError(error))) throw error
    return webFetchVerdict(await permissions(), url)
  }
}

/**
 * How a session's WebFetch rules (`permissions` shaped as settings hold them,
 * as sessionRules reads them) decide a fetch of `url`: a deny, else an ask, from a bare `WebFetch`
 * rule or a `WebFetch(domain:...)` naming the URL's host, a `*.` pattern
 * covering the domain and its subdomains. Both sides are compared as the URL
 * parser spells a host (lower case, punycode) with any trailing dot dropped.
 * Matching is generous, since only a refusal hangs on it: an allow and no
 * rule both let a poll go, as the mode's own ask does.
 */
export function webFetchVerdict(permissions: unknown, url: string): LiveVerdict {
  let host: string
  try {
    host = domainOf(new URL(url).hostname)
  } catch {
    return { decision: 'deny', reason: 'the URL does not parse' }
  }
  const list = (key: 'deny' | 'ask'): string[] => {
    const rules = typeof permissions === 'object' && permissions !== null ? (permissions as Record<string, unknown>)[key] : undefined
    return Array.isArray(rules) ? rules.filter((r): r is string => typeof r === 'string') : []
  }
  const covers = (rule: string): boolean => {
    const r = rule.replace(/\s+/g, '')
    if (r === WEB_FETCH) return true
    const m = /^WebFetch\(domain:(.+)\)$/i.exec(r)
    if (m === null) return false
    const pattern = m[1]!
    if (pattern === '*') return true
    if (pattern.startsWith('*.')) {
      const domain = domainOf(pattern.slice(2))
      return host === domain || host.endsWith(`.${domain}`)
    }
    return host === domainOf(pattern)
  }
  for (const decision of ['deny', 'ask'] as const) {
    const rule = list(decision).find(covers)
    if (rule !== undefined) return { decision, rule }
  }
  return { decision: 'ask' }
}

/** A host or a rule's domain as the URL parser spells a host: lower case, punycode, no trailing dot. */
function domainOf(name: string): string {
  const bare = name.trim().toLowerCase().replace(/\.+$/, '')
  if (!/^[^\s/?#@:\\[\]]+$/.test(bare)) return bare
  try {
    return new URL(`http://${bare}`).hostname.replace(/\.+$/, '')
  } catch {
    return bare
  }
}

/** Throws GateRefusal unless this session's WebFetch rules let it fetch `url` with nobody asked. */
export function gateUrl(url: string, verdict: LiveVerdict): void {
  const host = hostOf(url)
  const refused = refusalOf(verdict, `fetching ${host}`, `fetching ${host}`)
  if (refused !== undefined) throw new GateRefusal(refused)
}

/**
 * Why `url`'s host is no public one, as "url host H is ...", or undefined
 * when it may be one (a URL that does not parse is refused). Read after the
 * URL parser normalized the host, so 2852039166, 0xA9FEA9FE and 0251.0376.0251.0376
 * all read as 169.254.169.254, and an IPv6 address is in brackets.
 */
export function nonPublicUrl(url: string): string | undefined {
  let hostname: string
  try {
    hostname = new URL(url).hostname
  } catch {
    return `url "${url.slice(0, 80)}" does not parse`
  }
  const why = nonPublicHost(hostname)
  return why === undefined ? undefined : `url host ${hostname.replace(/\.+$/, '')} is ${why}`
}

/** IPv4 blocks no public URL is on: [first address, prefix length, what it is]. */
const IPV4_BLOCKS: readonly (readonly [string, number, string])[] = [
  ['0.0.0.0', 8, 'a "this network" address'],
  ['10.0.0.0', 8, 'a private address'],
  ['100.64.0.0', 10, 'a shared (carrier NAT) address'],
  ['127.0.0.0', 8, 'a loopback address'],
  ['169.254.0.0', 16, 'a link-local address'],
  ['172.16.0.0', 12, 'a private address'],
  ['192.0.0.0', 24, 'an IETF protocol address'],
  ['192.168.0.0', 16, 'a private address'],
  ['198.18.0.0', 15, 'a benchmarking address'],
  ['224.0.0.0', 4, 'a multicast address'],
  ['240.0.0.0', 4, 'a reserved address'],
]

/** Name suffixes only a local network resolves: mDNS, cloud and home networks, Kubernetes services, company networks. */
const LOCAL_SUFFIXES = ['.local', '.internal', '.home.arpa', '.lan', '.localdomain', '.svc', '.corp']

/**
 * Why `hostname`, as the URL parser serialized it, is no public host, or
 * undefined when it may be one: a loopback, private, link-local, multicast or
 * reserved address, IPv4 or IPv6 (an IPv4 one inside an IPv6 address, mapped,
 * NAT64, compatible, 6to4 or Teredo, too, and the local-use NAT64 and
 * discard-only IPv6 blocks whole), localhost (and localhost.localdomain), a
 * single-label name, or a name under .local, .internal, .home.arpa, .lan,
 * .localdomain, .svc or .corp. Only the host as written is read: a public
 * name that resolves to a private address cannot be caught, since a mod has
 * no DNS API and a response carries no peer address.
 */
export function nonPublicHost(hostname: string): string | undefined {
  const host = hostname.toLowerCase().replace(/\.+$/, '')
  if (host.startsWith('[') && host.endsWith(']')) {
    const words = ipv6Words(host.slice(1, -1))
    return words === undefined ? 'an IPv6 address that does not parse' : ipv6Reason(words)
  }
  const v4 = ipv4Value(host)
  if (v4 !== undefined) return ipv4Reason(v4)
  if (host === 'localhost' || host.endsWith('.localhost') || host === 'localhost.localdomain') return 'a loopback name'
  if (!host.includes('.')) return 'a single-label name, which only a local network resolves'
  if (LOCAL_SUFFIXES.some(s => host.endsWith(s))) return 'a name only a local network resolves'
  return undefined
}

/** A dotted-decimal IPv4 address as a 32-bit number, or undefined. */
function ipv4Value(text: string): number | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text)
  if (m === null) return undefined
  const octets = m.slice(1, 5).map(Number)
  if (octets.some(o => o > 255)) return undefined
  return octets.reduce((n, o) => n * 256 + o, 0)
}

function ipv4Reason(address: number): string | undefined {
  for (const [first, bits, what] of IPV4_BLOCKS) {
    const size = 2 ** (32 - bits)
    const start = ipv4Value(first)!
    if (address >= start && address < start + size) return what
  }
  return undefined
}

/** An IPv6 address (no brackets) as its eight 16-bit words, or undefined when it does not parse. */
function ipv6Words(text: string): number[] | undefined {
  const halves = text.split('::')
  if (halves.length > 2) return undefined
  const wordsOf = (part: string, last: boolean): number[] | undefined => {
    if (part === '') return []
    const pieces = part.split(':')
    const out: number[] = []
    for (const [i, piece] of pieces.entries()) {
      const v4 = last && i === pieces.length - 1 ? ipv4Value(piece) : undefined
      if (v4 !== undefined) out.push(Math.floor(v4 / 65536), v4 % 65536)
      else if (/^[0-9a-f]{1,4}$/.test(piece)) out.push(parseInt(piece, 16))
      else return undefined
    }
    return out
  }
  const head = wordsOf(halves[0]!, halves.length === 1)
  const tail = halves.length === 2 ? wordsOf(halves[1]!, true) : []
  if (head === undefined || tail === undefined) return undefined
  if (halves.length === 1) return head.length === 8 ? head : undefined
  const fill = 8 - head.length - tail.length
  return fill < 1 ? undefined : [...head, ...Array<number>(fill).fill(0), ...tail]
}

function ipv6Reason(w: readonly number[]): string | undefined {
  const zero = (from: number, to: number) => w.slice(from, to).every(x => x === 0)
  if (zero(0, 8)) return 'the unspecified address'
  if (zero(0, 7) && w[7] === 1) return 'a loopback address'
  const first = w[0]!
  if (first >= 0xfc00 && first <= 0xfdff) return 'a unique local (private) address'
  if (first >= 0xfe80 && first <= 0xfebf) return 'a link-local address'
  if (first >= 0xfec0 && first <= 0xfeff) return 'a site-local address'
  if (first >= 0xff00) return 'a multicast address'
  // NAT64 for a local network (64:ff9b:1::/48, RFC 8215) and the discard-only block (100::/64, RFC 6666) reach no public host.
  if (first === 0x64 && w[1] === 0xff9b && w[2] === 1) return 'a local-use NAT64 address'
  if (first === 0x100 && zero(1, 4)) return 'a discard-only address'
  const v4 = (high: number, low: number) => high * 65536 + low
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), translated (::ffff:0:a.b.c.d), NAT64 (64:ff9b::a.b.c.d) and compatible (::a.b.c.d).
  const mapped = zero(0, 5) && w[5] === 0xffff
  const translated = zero(0, 4) && w[4] === 0xffff && w[5] === 0
  const nat64 = first === 0x64 && w[1] === 0xff9b && zero(2, 6)
  if (mapped || translated || nat64 || zero(0, 6)) {
    const why = ipv4Reason(v4(w[6]!, w[7]!))
    if (why !== undefined) return `${why} inside an IPv6 address`
  }
  // 6to4 (2002::/16) carries an IPv4 address in its second and third words.
  if (first === 0x2002) {
    const why = ipv4Reason(v4(w[1]!, w[2]!))
    if (why !== undefined) return `${why} inside a 6to4 address`
  }
  // Teredo (2001:0::/32) carries two: its server's in the third and fourth words, its client's, inverted, in the last two.
  if (first === 0x2001 && w[1] === 0) {
    const why = ipv4Reason(v4(w[2]!, w[3]!)) ?? ipv4Reason(v4(w[6]! ^ 0xffff, w[7]! ^ 0xffff))
    if (why !== undefined) return `${why} inside a Teredo address`
  }
  return undefined
}

/** A GET of `url` as an outcome: its body and content type on a 2xx; a redirect, any other status or a failure is an error that says so, quoting nothing of the body. */
async function fetchOutcome(io: LiveIo, url: string): Promise<LiveOutcome> {
  let res: LiveFetched
  try {
    res = await io.fetch(url)
  } catch (error) {
    return { isError: true, text: describeError(error) }
  }
  if (res.status >= 300 && res.status < 400) return { isError: true, text: `it answered with a redirect (HTTP ${res.status}); redirects are not followed.` }
  if (res.status < 200 || res.status >= 300) return { isError: true, text: `it answered HTTP ${res.status} (${bodyLabel(res.text, res.contentType)}).` }
  return { text: res.text, ...(res.contentType !== undefined ? { contentType: res.contentType } : {}) }
}

/** A URL body as a failure names it: its media type and its size, never its text. */
function bodyLabel(text: string, contentType: string | undefined): string {
  const bytes = utf8Bytes(text)
  return `${mediaTypeOf(contentType)}, ${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`
}

/** A Content-Type header's media type (`text/html`), or a phrase where it is missing or unreadable: the header is the server's text. */
function mediaTypeOf(contentType: string | undefined): string {
  if (contentType === undefined || contentType.trim() === '') return 'no content type'
  const type = contentType.split(';', 1)[0]!.trim().toLowerCase()
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/.test(type) ? type : 'an unreadable content type'
}

/** `text`'s length in UTF-8 bytes, counted no further than just past `max`. */
export function utf8Bytes(text: string, max = Infinity): number {
  let n = 0
  for (let i = 0; i < text.length && n <= max; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) n += 1
    else if (c < 0x800) n += 2
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4
      i++
    } else n += 3
  }
  return n
}

/** The host of `url`, or its start when it does not parse. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host || url.slice(0, 80)
  } catch {
    return url.slice(0, 80)
  }
}

/**
 * One query's result text as a chart: a table (through its `series`
 * expressions, if any) or JSON series. On an appending chart (`poll.append`)
 * a table with no x gets the poll's time as one; on another chart, the
 * first poll refuses a single row with no x, which every poll would replace.
 * A text over LIVE_TEXT_MAX is refused before it is read. Where a result
 * holds no table, an MCP tool's text is quoted (its longest line, at most
 * QUOTE_MAX characters); a URL body is not, only its media type and size.
 */
export function queryData(
  text: string,
  q: LiveQuery,
  strict: boolean,
  where: string,
  poll?: { readonly now: number; readonly append: boolean; readonly contentType?: string },
): ChartData {
  if (utf8Bytes(text, LIVE_TEXT_MAX) > LIVE_TEXT_MAX) throw new ChartError('too-large', `${where}: it answered more than 4 MiB, the most a live chart reads in a poll.`)
  try {
    const parsed = q.path !== undefined ? parseJsonAt(text, q.path) : parseTableText(text)
    if ('series' in parsed) {
      if (q.series !== undefined) throw new ChartError('bad-input', 'its series exprs need a table, and the result holds series.')
      return inlineChart({ title: 'live', series: parsed.series })
    }
    let table: Table = parsed.table
    let x = q.x
    if (poll?.append === true) ({ table, x } = stampTime(table, poll.now, q.x))
    else if (strict && table.rows.length === 1 && xColumnOf(table, q.x) === undefined) {
      throw new ChartError('bad-input', 'it answers one row and no time, so each poll would replace the last: pass live.append true to add a point per poll.')
    }
    if (q.series === undefined) {
      return tableToChart(table, {
        title: 'live',
        ...(x !== undefined ? { x } : {}),
        ...(q.columns !== undefined ? { columns: q.columns } : {}),
        ...(q.split !== undefined ? { split: q.split } : {}),
      })
    }
    const derived = deriveTable(
      table,
      q.series.map(s => ({ name: s.name, expr: compileExpr(s.expr) })),
      { ...(x !== undefined ? { x } : {}), strict },
    )
    const data = tableToChart(derived.table, { title: 'live', ...(derived.x !== undefined ? { x: derived.x } : {}), columns: q.series.map(s => s.name) })
    const units = new Map(q.series.flatMap(s => (s.unit ? [[s.name, s.unit] as const] : [])))
    return { ...data, series: data.series.map(s => (units.has(s.name) ? { ...s, unit: units.get(s.name)! } : s)) }
  } catch (error) {
    const e = toChartError(error)
    const said = isTabular(text) ? '' : q.url !== undefined ? ` Its result holds no table (${bodyLabel(text, poll?.contentType)}).` : ` Its result holds no table; it reads: "${excerpt(text)}"`
    throw new ChartError(e.kind, `${where}: ${e.message}${said}`)
  }
}

/** The queries' charts as one: their series side by side (a repeated name numbered), over the window they span together. */
export function mergeLive(parts: readonly ChartData[], title: string, unit?: string): ChartData {
  if (parts.length === 0) throw new ChartError('no-data', 'there are no queries.')
  const x = parts[0]!.x ?? 'time'
  if (parts.some(p => (p.x ?? 'time') !== x)) throw new ChartError('bad-input', 'the queries mix a time axis and a number axis.')
  const names = new Set<string>()
  const series: Series[] = []
  for (const p of parts) {
    for (const s of p.series) {
      let name = s.name
      for (let n = 2; names.has(name); n++) name = `${s.name} ${n}`
      names.add(name)
      series.push({ name, points: s.points, ...(s.unit ? { unit: s.unit } : p.unit ? { unit: p.unit } : {}) })
    }
  }
  if (series.length > MAX_INPUT_SERIES) throw new ChartError('too-large', `the queries give ${series.length} series; the limit is ${MAX_INPUT_SERIES}.`)
  return {
    title,
    ...(unit ? { unit } : {}),
    x,
    series,
    from: Math.min(...parts.map(p => p.from)),
    to: Math.max(...parts.map(p => p.to)),
    ...(parts.some(p => p.namesFromData === true) ? { namesFromData: true } : {}),
  }
}

/** Points per series an appending chart keeps: one per poll for its whole time, at most MAX_INLINE_POINTS, and at most APPEND_POINTS_MAX across `count` series. */
export function appendCap(spec: Pick<LiveSpec, 'every' | 'minutes'>, count: number): number {
  const polls = Math.ceil((spec.minutes * 60) / spec.every) + 1
  return Math.max(1, Math.min(MAX_INLINE_POINTS, polls, Math.floor(APPEND_POINTS_MAX / Math.max(1, count))))
}

/**
 * An appending chart after a poll: the poll's points added to those kept
 * from the polls before. A point at an x already held replaces it (a source
 * that answers a window repeats most of it), a series the poll lacks keeps
 * its points, and each series keeps its latest `appendCap` points. A poll on
 * the other kind of axis starts over.
 */
export function appendLive(kept: LiveBuffer | null, polled: ChartData, spec: Pick<LiveSpec, 'every' | 'minutes'>): ChartData {
  const x = polled.x ?? 'time'
  const old = new Map<string, LiveBuffer['series'][number]>(kept !== null && kept.x === x ? kept.series.map(s => [s.name, s] as const) : [])
  const fresh = new Map<string, Series>(polled.series.map(s => [s.name, s] as const))
  const names = [...old.keys(), ...[...fresh.keys()].filter(n => !old.has(n))]
  if (names.length > MAX_INPUT_SERIES) throw new ChartError('too-large', `the polls so far give ${names.length} series; the limit is ${MAX_INPUT_SERIES}.`)
  const cap = appendCap(spec, names.length)
  let from = Infinity
  let to = -Infinity
  const series: Series[] = names.map(name => {
    const byX = new Map<number, number | null>()
    for (const [t, v] of old.get(name)?.points ?? []) byX.set(t, v)
    for (const [t, v] of fresh.get(name)?.points ?? []) byX.set(t, v)
    const points: Point[] = [...byX.entries()].sort((a, b) => a[0] - b[0]).slice(-cap)
    for (const [t] of points) {
      if (t < from) from = t
      if (t > to) to = t
    }
    const unit = fresh.get(name)?.unit ?? old.get(name)?.unit
    return { name, points, ...(unit !== undefined ? { unit } : {}) }
  })
  return { title: polled.title, ...(polled.unit !== undefined ? { unit: polled.unit } : {}), x, series, from, to, ...(polled.namesFromData === true ? { namesFromData: true } : {}) }
}

/** An appending chart's points, as kept between polls. */
export function bufferOf(data: ChartData): LiveBuffer {
  return { x: data.x ?? 'time', series: data.series.map(s => ({ name: s.name, points: s.points, ...(s.unit !== undefined ? { unit: s.unit } : {}) })) }
}

/** Whether `text` reads as data at all: JSON, a markdown table, or a delimited header line. */
function isTabular(text: string): boolean {
  const body = text.trim()
  if (body.startsWith('[') || body.startsWith('{')) return true
  if (parseMarkdownTables(body).length > 0) return true
  const first = body.split(/\r?\n/, 1)[0] ?? ''
  return /[,\t;]/.test(first)
}

/** The longest line of a tool's text, cleaned and cut to QUOTE_MAX characters: on a refusal or an error it is usually the sentence that says why. */
export function excerpt(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map(l => stripControls(l).replace(/\*\*|__|`/g, '').trim())
    .filter(l => l !== '')
  const longest = lines.reduce((a, b) => (b.length > a.length ? b : a), '')
  return clip(longest, QUOTE_MAX)
}

/** `text` on one line, controls dropped, cut to QUOTE_MAX characters. */
function oneLine(text: string): string {
  return clip(stripControls(text).replace(/\s+/g, ' ').trim(), QUOTE_MAX)
}

/** `text` cut to `max` characters, the last a period when it is cut. */
export function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}.` : text
}
