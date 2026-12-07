// The chart tool's input, read off the tool.run event (its fields arrive at
// the top level, beside `tool` and `tool_use_id`) and checked field by field:
// it comes from the model, and the schema is a hint, not a guarantee.
import type { LiveQuery, LiveRead, LiveSeriesSpec, LiveSpec } from '../types'
import { fillTimes, nonPublicUrl } from './live'
import { NAME_MAX, UNIT_MAX } from './lib/data'
import { compileExpr } from './lib/expr'
import { stripName } from './lib/text'
import { ChartError } from './lib/types'
import {
  COLUMN_MAX,
  COLUMNS_MAX,
  LIVE_EVERY_DEFAULT,
  LIVE_EVERY_MAX,
  LIVE_EVERY_MIN,
  LIVE_INPUT_MAX,
  LIVE_MINUTES_DEFAULT,
  LIVE_MINUTES_MAX,
  LIVE_QUERIES_MAX,
  JSON_PATH_MAX,
  LIVE_SERIES_MAX,
  PATH_MAX,
  SPLIT_MAX,
  STYLES,
  URL_MAX,
} from './spec'
import type { Style } from './spec'
import { MCP_TOOL_MAX } from './spec'

/** An MCP tool as the model names it. Its length (MCP_TOOL_MAX) is checked first: the pattern backtracks over a long run of underscores. */
const MCP_TOOL = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/
/** Keys a `$.tool.call` input reserves for itself. */
const RESERVED_KEYS = new Set(['tool', 'tool_use_id', 'consent'])
/** A live query's fields. */
const QUERY_KEYS = ['tool', 'input', 'url', 'path', 'series', 'x', 'columns', 'split']
/**
 * Words that make a query parameter read as a credential. A live chart's URL
 * is in the transcript and the chart's state, and goes out on every poll, so
 * it may fetch public URLs only. A parameter's name is split into words
 * (WORD_BREAK) and refused when a word is one of these or ends in one of
 * CREDENTIAL_ENDINGS (accesstoken, clientsecret, appkey, PHPSESSID; monkey
 * too, a false positive the plain rule keeps), unless that word is a paging
 * token (pagingToken). This catches a key pasted into a query; it is hygiene,
 * no guard against data sent out in a parameter's value, and a key in the
 * URL's path (/bot<token>/getMe, a webhook's /services/...) is out of its
 * scope: a path has no names to read.
 */
const SECRET_WORDS = new Set(['key', 'apikey', 'appid', 'token', 'secret', 'password', 'passwd', 'pwd', 'pass', 'passphrase', 'passcode', 'otp', 'auth', 'authorization', 'signature', 'sig', 'hmac', 'session', 'sessionid', 'sessid', 'sid', 'credential', 'credentials', 'jwt', 'bearer', 'cookie', 'private', 'privatekey'])
/** Word endings that make a compound word a credential's, plurals too: apitoken, secretkey, JSESSIONID, apikeys. */
const CREDENTIAL_ENDINGS = ['key', 'keys', 'token', 'tokens', 'secret', 'secrets', 'password', 'passwords', 'passwd', 'passphrase', 'passcode', 'sessid', 'sessionid']
/** Words that make a token a page's, not a credential: next_token, pageToken, nextPageToken, continuation_token, resumptionToken. */
const PAGING_WORDS = ['page', 'next', 'prev', 'previous', 'continuation', 'continue', 'cursor', 'sync', 'resumption']
/** Paging words alone, run together (nextpage): the only head one word may have before its `token` to be a paging token. A head splits into them one way at most, so the match stays linear. */
const PAGING_HEAD = new RegExp(`^(?:${PAGING_WORDS.join('|')})+$`)
/** Where a parameter name splits into words: any run of other characters, a camelCase step (aB, ABc) and a letter beside a digit. Each lookaround tests one character, so it stays linear. */
const WORD_BREAK = /[^A-Za-z0-9]+|(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/

/**
 * Whether `word`, lowercased, is a paging token: `token` right after a paging
 * word (page_token, nextPageToken), or one word of paging words alone then
 * `token` (nexttoken, nextpagetoken; not apikeypagetoken). `Token` alone is a
 * credential's.
 */
function pagingToken(word: string, before: string | undefined): boolean {
  if (word === 'token') return before !== undefined && PAGING_WORDS.includes(before)
  return word.endsWith('token') && PAGING_HEAD.test(word.slice(0, -'token'.length))
}

/** Whether a query parameter's name reads as a credential's (SECRET_WORDS). */
function credentialName(name: string): boolean {
  const words = name
    .split(WORD_BREAK)
    .filter(word => word !== '')
    .map(word => word.toLowerCase())
  return words.some((word, i) => (SECRET_WORDS.has(word) || CREDENTIAL_ENDINGS.some(end => word.endsWith(end))) && !pagingToken(word, words[i - 1]))
}
/** A fixed instant to fill a URL's {{now}} placeholders with, to check that it parses. */
const SOME_TIME = 1_767_225_600_000

type Common = {
  readonly title?: string
  readonly unit?: string
  readonly style?: Style
}

export type ChartRequest =
  | (Common & { readonly kind: 'series'; readonly series: unknown })
  | (Common & {
      readonly kind: 'file'
      readonly path: string
      readonly x?: string
      readonly columns?: readonly string[]
      readonly split?: readonly string[]
    })
  | (Common & { readonly kind: 'live'; readonly live: LiveSpec })

/** Checks the tool input. Throws ChartError (`bad-input`) naming the first problem. */
export function parseChartInput(input: unknown): ChartRequest {
  const e = (typeof input === 'object' && input !== null ? input : {}) as Readonly<Record<string, unknown>>
  const title = optionalString(e.title, 'title')
  const unit = optionalString(e.unit, 'unit')
  let style: Style | undefined
  if (e.style !== undefined && e.style !== null) {
    style = STYLES.find(s => s === e.style)
    if (style === undefined) throw bad(`style must be ${STYLES.join(' or ')}.`)
  }
  const common: Common = { ...(title !== undefined ? { title } : {}), ...(unit !== undefined ? { unit } : {}), ...(style !== undefined ? { style } : {}) }
  const hasSeries = e.series !== undefined && e.series !== null
  const hasFile = e.file !== undefined && e.file !== null
  const hasLive = e.live !== undefined && e.live !== null
  if (Number(hasSeries) + Number(hasFile) + Number(hasLive) !== 1) throw bad('pass exactly one of series (inline data), file (a path) or live (queries to re-run).')

  if (hasLive) {
    for (const k of ['x', 'columns', 'split'] as const) if (e[k] !== undefined && e[k] !== null) throw bad(`${k} applies to file only; a live query takes its own.`)
    return { kind: 'live', ...common, live: parseLive(e.live) }
  }

  if (hasSeries) {
    for (const k of ['x', 'columns', 'split'] as const) if (e[k] !== undefined && e[k] !== null) throw bad(`${k} applies to file only.`)
    return { kind: 'series', ...common, series: e.series }
  }
  if (typeof e.file !== 'string' || e.file.trim() === '') throw bad('file must be a path.')
  const path = e.file.trim()
  if (path.length > PATH_MAX) throw bad(`file is over ${PATH_MAX} characters.`)
  if (/[\x00-\x1f]/.test(path)) throw bad('file holds a control character.')
  // The Read check and the read must name the same file: ~ and a relative path are spelled for a shell or a working directory.
  if (!isAbsolutePath(path)) throw bad('file must be an absolute path: write the file under the working directory and pass its full path. ~ and relative paths are not expanded.')
  if (!isDataFileName(path)) throw bad('file must be a .csv, .tsv or .json file.')
  const x = optionalString(e.x, 'x', COLUMN_MAX)
  const columns = optionalList(e.columns, 'columns', COLUMNS_MAX)
  const split = optionalList(e.split, 'split', SPLIT_MAX)
  return {
    kind: 'file',
    ...common,
    path,
    ...(x !== undefined ? { x } : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(split !== undefined ? { split } : {}),
  }
}

/** Whether a path is absolute and local: `/...`, or a Windows drive's `C:\...` or `C:/...`. Not `~`, a relative path, or a network path (`//host`, `\\host`). */
export function isAbsolutePath(path: string): boolean {
  return /^\/(?!\/)/.test(path) || /^[A-Za-z]:[\\/]/.test(path)
}

/** Whether a path names a file the chart reads: `.csv`, `.tsv` or `.json`, in any case. */
export function isDataFileName(path: string): boolean {
  return /\.(csv|tsv|json)$/i.test(path)
}

function optionalString(v: unknown, what: string, max = 1000): string | undefined {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw bad(`${what} must be a string.`)
  if (v.length > max) throw bad(`${what} is over ${max} characters.`)
  return v.trim() === '' ? undefined : v
}

function optionalList(v: unknown, what: string, maxItems: number): string[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || !v.every(s => typeof s === 'string' && s.length > 0 && s.length <= COLUMN_MAX)) {
    throw bad(`${what} must be a list of column names.`)
  }
  if (v.length > maxItems) throw bad(`${what} holds more than ${maxItems} names.`)
  return v.length === 0 ? undefined : (v as string[])
}

function parseLive(v: unknown): LiveSpec {
  if (!isRecord(v)) throw bad('live must be an object: { queries, every?, minutes?, append? }.')
  for (const k of Object.keys(v)) if (!['queries', 'every', 'minutes', 'append'].includes(k)) throw bad(`live has an unknown field "${k}".`)
  if (!Array.isArray(v.queries) || v.queries.length === 0) throw bad('live.queries must be a non-empty array of { tool, input } or { url }.')
  if (v.queries.length > LIVE_QUERIES_MAX) throw bad(`live.queries holds more than ${LIVE_QUERIES_MAX} queries.`)
  const queries = v.queries.map((q: unknown, i) => parseQuery(q, `live query ${i + 1}`))
  const every = boundedNumber(v.every, 'live.every', LIVE_EVERY_MIN, LIVE_EVERY_MAX, LIVE_EVERY_DEFAULT)
  const minutes = boundedNumber(v.minutes, 'live.minutes', 1, LIVE_MINUTES_MAX, LIVE_MINUTES_DEFAULT)
  if (v.append !== undefined && v.append !== null && typeof v.append !== 'boolean') throw bad('live.append must be true or false.')
  return { queries, every, minutes, ...(v.append === true ? { append: true } : {}) }
}

function parseQuery(v: unknown, where: string): LiveQuery {
  if (!isRecord(v)) throw bad(`${where} must be an object: { tool, input } or { url }, with series? and the rest.`)
  for (const k of Object.keys(v)) if (!QUERY_KEYS.includes(k)) throw bad(`${where} has an unknown field "${k}".`)
  const hasTool = v.tool !== undefined && v.tool !== null
  const hasUrl = v.url !== undefined && v.url !== null
  if (hasTool === hasUrl) throw bad(`${where}: pass exactly one of tool (an MCP tool) or url (a URL to GET).`)
  const read = parseRead(v, where)
  if (hasUrl) {
    if (v.input !== undefined && v.input !== null) throw bad(`${where}: input goes with tool; a url query sends its URL alone.`)
    return { url: parseUrl(v.url, where), ...read }
  }
  if (typeof v.tool !== 'string' || v.tool.length > MCP_TOOL_MAX || !MCP_TOOL.test(v.tool)) throw bad(`${where}: tool must name an MCP tool, mcp__<server>__<tool>.`)
  if (v.tool.startsWith('mcp__charts__')) throw bad(`${where}: a live chart cannot poll this plugin's own tools.`)
  const raw = v.input === undefined || v.input === null ? {} : v.input
  if (!isRecord(raw)) throw bad(`${where}: input must be an object.`)
  for (const k of Object.keys(raw)) if (RESERVED_KEYS.has(k)) throw bad(`${where}: input cannot hold "${k}".`)
  let json: string
  try {
    json = JSON.stringify(raw)
  } catch {
    throw bad(`${where}: input is not plain JSON.`)
  }
  if (json.length > LIVE_INPUT_MAX) throw bad(`${where}: input is over ${LIVE_INPUT_MAX} characters as JSON.`)
  return { tool: v.tool, input: JSON.parse(json) as Record<string, unknown>, ...read }
}

/** How a query's result is read: series, or x, columns and split; and a JSON path. */
function parseRead(v: Readonly<Record<string, unknown>>, where: string): LiveRead {
  const series = parseLiveSeries(v.series, where)
  const x = optionalString(v.x, `${where} x`, COLUMN_MAX)
  const columns = optionalList(v.columns, `${where} columns`, COLUMNS_MAX)
  const split = optionalList(v.split, `${where} split`, SPLIT_MAX)
  if (series !== undefined && (columns !== undefined || split !== undefined)) throw bad(`${where}: series replaces columns and split; pass one or the other.`)
  const path = optionalString(v.path, `${where} path`, JSON_PATH_MAX)
  if (path !== undefined && (/[\x00-\x1f]/.test(path) || path.split('.').some(step => step.trim() === ''))) {
    throw bad(`${where}: path must be keys and indexes joined by dots, such as data.items or 0.price.`)
  }
  return {
    ...(series !== undefined ? { series } : {}),
    ...(x !== undefined ? { x } : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(split !== undefined ? { split } : {}),
    ...(path !== undefined ? { path } : {}),
  }
}

/** A URL a live chart may GET: http or https, to a public host (nonPublicUrl), with no user name, password or credential-like parameter. */
function parseUrl(v: unknown, where: string): string {
  if (typeof v !== 'string' || v.trim() === '') throw bad(`${where}: url must be an http or https URL.`)
  const url = v.trim()
  if (url.length > URL_MAX) throw bad(`${where}: url is over ${URL_MAX} characters.`)
  const filled = String(fillTimes(url, SOME_TIME))
  if (/[\x00-\x20\x7f]/.test(filled)) throw bad(`${where}: url holds a space or a control character.`)
  let parsed: URL
  try {
    parsed = new URL(filled)
  } catch {
    throw bad(`${where}: url "${url.slice(0, 80)}" does not parse as a URL.`)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw bad(`${where}: url must be http or https, not ${parsed.protocol.replace(/:$/, '')}.`)
  if (parsed.username !== '' || parsed.password !== '') throw bad(`${where}: url cannot hold a user name or password. A live chart fetches public URLs only.`)
  const local = nonPublicUrl(filled)
  if (local !== undefined) throw bad(`${where}: ${local}. A live chart fetches public URLs only.`)
  const names: string[] = []
  parsed.searchParams.forEach((_value, name) => names.push(name))
  const secret = names.find(credentialName)
  if (secret !== undefined) throw bad(`${where}: url passes "${secret}", which reads as a key or token. A live chart fetches public URLs only.`)
  return url
}

function parseLiveSeries(v: unknown, where: string): LiveSeriesSpec[] | undefined {
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.length === 0) throw bad(`${where}: series must be a non-empty array of { name, expr }.`)
  if (v.length > LIVE_SERIES_MAX) throw bad(`${where}: series holds more than ${LIVE_SERIES_MAX} items.`)
  return v.map((s: unknown, i): LiveSeriesSpec => {
    if (!isRecord(s)) throw bad(`${where} series ${i + 1} must be { name, expr, unit? }.`)
    const name = typeof s.name === 'string' ? stripName(s.name).trim() : ''
    if (name === '' || name.length > NAME_MAX) throw bad(`${where} series ${i + 1}: name must be 1 to ${NAME_MAX} characters.`)
    if (typeof s.expr !== 'string') throw bad(`${where} series "${name}": expr must be a string.`)
    compileExpr(s.expr)
    const unit = optionalString(s.unit, `${where} series "${name}" unit`, UNIT_MAX)
    return { name, expr: s.expr, ...(unit !== undefined ? { unit } : {}) }
  })
}

function boundedNumber(v: unknown, what: string, min: number, max: number, fallback: number): number {
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) throw bad(`${what} must be a number from ${min} to ${max}.`)
  return v
}

function isRecord(v: unknown): v is Readonly<Record<string, unknown>> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function bad(message: string): ChartError {
  return new ChartError('bad-input', message)
}
