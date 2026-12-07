// Time ranges, timestamps and local clock labels. No Intl in the hooks
// environment: local time is UTC shifted by the offset Date reports, and
// every label function takes an explicit `offsetMin` (minutes east of UTC)
// so tests are deterministic.
import { ChartError } from './types'

export const SECOND = 1_000
export const MINUTE = 60_000
export const HOUR = 3_600_000
export const DAY = 86_400_000

/** The ranges the plugins offer. parseRange accepts more. */
export const RANGE_PRESETS = ['15m', '1h', '6h', '24h', '7d'] as const
export type RangePreset = (typeof RANGE_PRESETS)[number]

const UNIT_MS: Readonly<Record<string, number>> = { s: SECOND, m: MINUTE, h: HOUR, d: DAY, w: 7 * DAY }

/**
 * `15m`, `1h`, `6h`, `24h`, `7d` (any `<n><s|m|h|d|w>`), optionally written
 * `now-6h`, to milliseconds. Undefined for anything else and for ranges
 * outside 1 minute to 31 days.
 */
export function parseRange(text: string): number | undefined {
  if (typeof text !== 'string') return undefined
  const m = /^\s*(?:now\s*-\s*)?(\d{1,5})\s*([smhdw])\s*$/i.exec(text)
  if (!m) return undefined
  const ms = Number(m[1]) * UNIT_MS[m[2]!.toLowerCase()]!
  return ms >= MINUTE && ms <= 31 * DAY ? ms : undefined
}

/** A duration as the shortest exact `<n><unit>`: 15m, 6h, 24h, 7d. */
export function formatRange(ms: number): string {
  if (ms >= 2 * DAY && ms % DAY === 0) return `${ms / DAY}d`
  if (ms % HOUR === 0 && ms >= HOUR) return `${ms / HOUR}h`
  if (ms % MINUTE === 0 && ms >= MINUTE) return `${ms / MINUTE}m`
  return `${Math.round(ms / SECOND)}s`
}

/** RFC 3339 in UTC without milliseconds: `2026-01-15T09:30:45Z`. */
export function toRfc3339(ms: number): string {
  if (!Number.isFinite(ms)) throw new ChartError('bad-input', 'invalid time')
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i

/**
 * A timestamp to epoch ms: ISO 8601 / RFC 3339 (`2026-01-15T09:30:45Z`,
 * `2026-01-15 09:30:45`, a missing zone read as UTC),
 * epoch seconds (1e9 to 1e11) or epoch ms (1e12 to 1e14), as numbers or
 * digit strings. Undefined for anything else.
 */
export function parseTime(value: unknown): number | undefined {
  if (typeof value === 'number') return epochNumber(value)
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  if (/^\d+(\.\d+)?$/.test(text)) return epochNumber(Number(text))
  const m = ISO.exec(text)
  if (!m) return undefined
  const y = Number(m[1])
  const mo = Number(m[2])
  const d = Number(m[3])
  const h = Number(m[4] ?? 0)
  const mi = Number(m[5] ?? 0)
  const s = Number(m[6] ?? 0)
  // A date past its month's end (Feb 30) or an hour past 23 is no time; Date would roll it over.
  if (mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59 || s > 60) return undefined
  const frac = m[7] ? Math.round(Number('0.' + m[7]) * 1000) : 0
  // Counted from the calendar, not with Date.UTC, which reads years 0 to 99 as 1900 to 1999.
  let t = daysFromCivil(y, mo, d) * DAY + ((h * 60 + mi) * 60 + s) * SECOND + frac
  const zone = m[8]
  if (zone && zone !== 'Z' && zone !== 'z') {
    // [+-]HH:MM or [+-]HHMM
    const hours = Number(zone.slice(1, 3))
    const minutes = Number(zone.slice(-2))
    if (minutes > 59 || hours * 60 + minutes > MAX_OFFSET_MIN) return undefined
    t -= (zone[0] === '-' ? -1 : 1) * (hours * 60 + minutes) * MINUTE
  }
  // Second 60 is a leap second, the last of a UTC day, read as the first of the next; anywhere else it is no time.
  if (s === 60 && (((t - frac) % DAY) + DAY) % DAY !== 0) return undefined
  return Number.isFinite(t) ? t : undefined
}

function epochNumber(n: number): number | undefined {
  if (!Number.isFinite(n)) return undefined
  if (n >= 1e12 && n < 1e14) return n
  if (n >= 1e9 && n < 1e11) return n * 1000
  return undefined
}

/** The furthest a UTC offset reaches from UTC, in minutes (offsets run from -12:00 to +14:00); one further out is no offset. */
const MAX_OFFSET_MIN = 14 * 60

/** Days from 1970-01-01 to day `d` of month `mo` (1 to 12) of year `y`, in the proleptic Gregorian calendar Date counts in (Howard Hinnant's days_from_civil). */
function daysFromCivil(y: number, mo: number, d: number): number {
  const yy = mo <= 2 ? y - 1 : y
  const era = Math.floor(yy / 400)
  const yoe = yy - era * 400
  const doy = Math.floor((153 * (mo > 2 ? mo - 3 : mo + 9) + 2) / 5) + d - 1
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy
  return era * 146_097 + doe - 719_468
}

/** Days in month `mo` (1 to 12) of year `y`, in the proleptic Gregorian calendar Date counts in. */
function daysInMonth(y: number, mo: number): number {
  if (mo === 2) return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28
  return mo === 4 || mo === 6 || mo === 9 || mo === 11 ? 30 : 31
}

const NICE_SEC = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400]

/** The smallest nice bucket, in seconds, that splits `rangeMs` into at most `maxPoints` buckets. */
export function niceIntervalSec(rangeMs: number, maxPoints: number): number {
  const points = Math.max(1, Math.floor(Number.isFinite(maxPoints) ? maxPoints : 1))
  const sec = Math.max(1, (Number.isFinite(rangeMs) ? rangeMs : 0) / SECOND)
  for (const s of NICE_SEC) if (sec / s <= points) return s
  return Math.ceil(sec / points / 86400) * 86400
}

/** `ms` rounded down to a multiple of `stepMs` (epoch aligned). */
export function alignDown(ms: number, stepMs: number): number {
  return stepMs > 0 ? Math.floor(ms / stepMs) * stepMs : ms
}

/** Minutes east of UTC in this environment's local zone at instant `ms`. */
export function localOffsetMin(ms: number): number {
  const off = -new Date(ms).getTimezoneOffset()
  return Number.isFinite(off) ? off : 0
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const pad2 = (n: number): string => String(n).padStart(2, '0')

function shifted(ms: number, offsetMin: number | undefined): Date {
  return new Date(ms + (offsetMin ?? localOffsetMin(ms)) * MINUTE)
}

/** Local `HH:MM`, or `HH:MM:SS` with `seconds`. */
export function clockLabel(ms: number, opts: { seconds?: boolean; offsetMin?: number } = {}): string {
  const d = shifted(ms, opts.offsetMin)
  const hm = `${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
  return opts.seconds ? `${hm}:${pad2(d.getUTCSeconds())}` : hm
}

/** Local `Jan 15 09:30`. */
export function dateTimeLabel(ms: number, offsetMin?: number): string {
  const d = shifted(ms, offsetMin)
  return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}

/** A window in local time: `09:30-09:45` within a day, else `Jan 14 09:30 - Jan 15 09:45`. */
export function rangeLabel(from: number, to: number, offsetMin?: number): string {
  if (to - from <= DAY) return `${clockLabel(from, { offsetMin })}-${clockLabel(to, { offsetMin })}`
  return `${dateTimeLabel(from, offsetMin)} - ${dateTimeLabel(to, offsetMin)}`
}

/** `UTC+01:00` for an offset in minutes east of UTC. */
export function utcOffsetLabel(offsetMin: number): string {
  const sign = offsetMin < 0 ? '-' : '+'
  const abs = Math.abs(Math.round(offsetMin))
  return `UTC${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`
}

export type TimeTick = { readonly t: number; readonly label: string }

const TICK_STEPS = [
  ...[1, 2, 5, 10, 15, 30].map(s => s * SECOND),
  ...[1, 2, 5, 10, 15, 30].map(m => m * MINUTE),
  ...[1, 2, 3, 6, 12].map(h => h * HOUR),
  ...[1, 2, 7].map(d => d * DAY),
]

/**
 * At most `maxTicks` round local times in [from, to], with labels: `HH:MM`
 * (`HH:MM:SS` below one-minute steps), and the date added when the window is
 * over a day (`Jan 15`, or `Jan 15 12:00` off midnight).
 */
export function timeTicks(from: number, to: number, maxTicks: number, offsetMin?: number): TimeTick[] {
  if (!Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) return []
  const n = Math.max(1, Math.floor(Number.isFinite(maxTicks) ? maxTicks : 1))
  const span = to - from
  const step = TICK_STEPS.find(s => Math.floor(span / s) + 1 <= n) ?? Math.ceil(span / n / DAY) * DAY
  const off = (offsetMin ?? localOffsetMin(from)) * MINUTE
  const out: TimeTick[] = []
  for (let t = Math.ceil((from + off) / step) * step - off; t <= to && out.length < n; t += step) {
    out.push({ t, label: tickLabel(t, span, step, offsetMin) })
  }
  return out
}

function tickLabel(t: number, span: number, step: number, offsetMin: number | undefined): string {
  if (step < MINUTE) return clockLabel(t, { seconds: true, offsetMin })
  if (span <= DAY) return clockLabel(t, { offsetMin })
  const d = shifted(t, offsetMin)
  const date = `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`
  return d.getUTCHours() === 0 && d.getUTCMinutes() === 0 ? date : `${date} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}`
}
