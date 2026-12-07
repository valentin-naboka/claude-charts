// Value axes and number formatting. rowAxis picks nice ticks that land
// exactly on whole rows (terminal rows, braille cells), so a label printed in
// a row sits level with the value it names.
import type { Series } from './types'

export type Extent = { readonly lo: number; readonly hi: number }

/** Min and max of every finite value whose time is within [from, to] (bounds optional); undefined when there is none. */
export function valueExtent(series: readonly Series[], from?: number, to?: number): Extent | undefined {
  let lo = Infinity
  let hi = -Infinity
  for (const s of series) {
    for (const [t, v] of s.points) {
      if (v === null || !Number.isFinite(v)) continue
      if (from !== undefined && t < from) continue
      if (to !== undefined && t > to) continue
      if (v < lo) lo = v
      if (v > hi) hi = v
    }
  }
  return lo <= hi ? { lo, hi } : undefined
}

const MANTISSAS = [1, 2, 2.5, 5]

/** Strips float noise: 0.30000000000000004 to 0.3. */
function clean(x: number): number {
  return Number(x.toPrecision(12))
}

/** The smallest 1, 2, 2.5 or 5 times a power of ten at or above `rough` (rough > 0). */
export function niceStep(rough: number): number {
  if (!(rough > 0) || !Number.isFinite(rough)) return 1
  const k = Math.floor(Math.log10(rough))
  for (const m of [...MANTISSAS, 10]) {
    const step = clean(m * 10 ** k)
    if (step >= rough * (1 - 1e-9)) return step
  }
  return clean(10 ** (k + 1))
}

/** Evenly spaced nice ticks covering [lo, hi], at most about `maxTicks` of them. `zero` forces or forbids a zero baseline (default autoZero). */
export function niceTicks(lo: number, hi: number, maxTicks: number, zero?: boolean): { min: number; max: number; step: number; ticks: number[] } {
  const [a, b] = normalizeDomain(lo, hi, zero)
  const step = niceStep((b - a) / Math.max(1, Math.floor(maxTicks) - 1))
  const nMin = Math.floor(a / step + 1e-9)
  const nMax = Math.max(nMin + 1, Math.ceil(b / step - 1e-9))
  const count = nMax - nMin
  // Bounded by count, not by n++: past 2^53, n++ stops moving and a loop on it never ends.
  if (!Number.isFinite(count) || count < 1 || count > MAX_TICK_LOOP) {
    return { min: a, max: b, step: clean(b - a), ticks: [clean(a), clean(b)] }
  }
  const ticks: number[] = []
  for (let i = 0; i <= count; i++) ticks.push(clean((nMin + i) * step))
  return { min: clean(nMin * step), max: clean(nMax * step), step, ticks }
}

const MAX_TICK_LOOP = 1000
// Values past this are clamped, so a span stays finite (1e308 - -1e308 is Infinity).
const MAX_ABS = 1e300
// Below this a value is drawn as zero: tick math on denormals underflows.
const MIN_ABS = 1e-200

/** Whether an axis should start at zero: all values on one side of it, the near end within half of the far end. */
export function autoZero(lo: number, hi: number): boolean {
  return (lo >= 0 && lo <= hi * 0.5) || (hi <= 0 && hi >= lo * 0.5)
}

function normalizeDomain(lo: number, hi: number, zero: boolean | undefined): [number, number] {
  const fit = (x: number) => (Math.abs(x) < MIN_ABS ? 0 : Math.max(-MAX_ABS, Math.min(MAX_ABS, x)))
  let a = Number.isFinite(lo) ? fit(lo) : 0
  let b = Number.isFinite(hi) ? fit(hi) : a
  if (a > b) [a, b] = [b, a]
  // A span below float precision (3e15 to 3e15+1) cannot be split into ticks: draw it as a flat line.
  if (b - a <= Math.max(Math.abs(a), Math.abs(b)) * 1e-12) a = b = (a + b) / 2
  if (a === b) {
    // A flat line reads best against zero.
    if (a === 0) b = 1
    else if (a > 0) a = 0
    else b = 0
    return [a, b]
  }
  if (zero ?? autoZero(a, b)) {
    if (a > 0) a = 0
    if (b < 0) b = 0
  }
  return [a, b]
}

export type RowTick = { readonly value: number; readonly row: number }

/**
 * A value axis over `rows` rows. `used` rows carry the plot, the bottom-most
 * `used` of the `rows`: the `top` rows above them stay empty, so ticks can sit
 * on whole rows. `ticks` run from the top (`max`) to the bottom (`min`); tick
 * `row` is counted from the first of the `rows`. A value's row is
 * rowPosition(axis, value), where a whole number is a row's middle.
 */
export type RowAxis = {
  readonly min: number
  readonly max: number
  readonly step: number
  readonly top: number
  readonly used: number
  readonly ticks: readonly RowTick[]
}

/**
 * Nice ticks for values lo..hi drawn over `rows` rows, every tick on a whole
 * row. `zero` forces or forbids a zero baseline (default autoZero); `maxTicks`
 * caps the tick count (default 6).
 */
export function rowAxis(lo: number, hi: number, rows: number, opts: { zero?: boolean; maxTicks?: number } = {}): RowAxis {
  const avail = Math.max(1, Math.floor(Number.isFinite(rows) ? rows : 1))
  const [a, b] = normalizeDomain(lo, hi, opts.zero)
  if (avail === 1) {
    const t = niceTicks(a, b, 2, false)
    return { min: t.min, max: t.max, step: clean(t.max - t.min), top: 0, used: 1, ticks: [{ value: t.max, row: 0 }] }
  }
  const maxIntervals = Math.max(1, Math.min(avail - 1, Math.floor(opts.maxTicks ?? 6) - 1))
  const target = Math.min(maxIntervals, Math.max(1, Math.round((avail - 1) / 3)))
  const span = b - a
  let best: { cost: number; step: number; nMin: number; n: number; used: number } | undefined
  const k0 = Math.floor(Math.log10(span / maxIntervals)) - 1
  // An offset loop: with k0 infinite, k++ never moves and k <= k0 + 3 holds forever.
  for (let dk = 0; dk <= 3 && Number.isFinite(k0); dk++) {
    const k = k0 + dk
    for (const m of MANTISSAS) {
      const step = clean(m * 10 ** k)
      const nMin = Math.floor(a / step + 1e-9)
      const base = Math.max(1, Math.ceil(b / step - 1e-9) - nMin)
      // Also try one more step on top: it can trade a little headroom for a whole-row fit.
      for (let n = base; n <= base + 1 && n <= maxIntervals; n++) {
        const used = Math.floor((avail - 1) / n) * n + 1
        const waste = (avail - used) / avail
        const slack = (n * step - span) / (n * step)
        // Unused rows and headroom both waste height; a tick count far from the target reads poorly.
        const cost = 2 * (waste + slack) + Math.abs(n - target) / target - n * 0.001
        if (best === undefined || cost < best.cost) best = { cost, step, nMin, n, used }
      }
    }
  }
  if (best === undefined) {
    return { min: a, max: b, step: clean(b - a), top: 0, used: avail, ticks: [{ value: b, row: 0 }, { value: a, row: avail - 1 }] }
  }
  const { step, nMin, n, used } = best
  const top = avail - used
  const perTick = (used - 1) / n
  const ticks: RowTick[] = []
  for (let i = n; i >= 0; i--) ticks.push({ value: clean((nMin + i) * step), row: top + (n - i) * perTick })
  return { min: clean(nMin * step), max: clean((nMin + n) * step), step, top, used, ticks }
}

/** The fractional row where `value` sits on `axis` (a whole number is a row's middle), clamped to the used rows. */
export function rowPosition(axis: RowAxis, value: number): number {
  const range = axis.max - axis.min
  const f = range > 0 ? (axis.max - value) / range : 0.5
  const clamped = Math.min(1, Math.max(0, f))
  return axis.top + clamped * (axis.used - 1)
}

/** `%` for percentage units, else empty: other units are shown once, not on every number. */
export function unitSuffix(unit?: string): string {
  return isPercentUnit(unit) ? '%' : ''
}

export function isPercentUnit(unit?: string): boolean {
  return unit !== undefined && /^\s*(%|percent|percentage)\s*$/i.test(unit)
}

const COMPACT: readonly [number, string][] = [
  [1e12, 'T'],
  [1e9, 'B'],
  [1e6, 'M'],
  [1e3, 'K'],
]

/**
 * An axis tick: in full with thousands separators under 10,000
 * (`2,500`), compact from there (`10K`, `1.25M`), with as many decimals as
 * `step` needs. `absMax`, the axis's largest absolute value, keeps one style
 * per axis.
 */
export function formatTick(value: number, step: number, absMax?: number): string {
  if (!Number.isFinite(value)) return ''
  if (Math.abs(value) < Math.abs(step) * 1e-9 || value === 0) return '0'
  const big = Math.max(Math.abs(absMax ?? 0), Math.abs(value))
  // Past the T suffix, or a step finer than 6 decimals: significant digits, as many as
  // tell neighbouring ticks apart (7.5e15, 3e-8, 1.000012).
  if (big >= 1e15 || decimalsOf(Math.abs(step), 20) > 6) {
    const digits = Math.min(15, Math.max(3, Math.ceil(Math.log10(big / Math.abs(step))) + 2))
    return trimZeros(value.toPrecision(digits))
  }
  const [div, suffix] = big >= 1e4 ? COMPACT.find(([d]) => big >= d)! : [1, '']
  const dec = decimalsOf(Math.abs(step) / div)
  const text = (value / div).toFixed(dec)
  return (div === 1 ? groupThousands(text) : text) + suffix
}

/**
 * A value for a legend or summary: 3 significant digits (`15.8`, `0.03`),
 * whole numbers with separators from 100 (`1,285`), compact from 10,000
 * (`12.3K`, `4.56M`), `%` appended for percentage units, `-` when not finite.
 */
/**
 * `value` with its unit spelled out: `42%` for a percent unit, `42 ms` for
 * any other, plain `42` without one. formatValue appends only `%`, since a
 * chart's header carries its unit; a sparkline row has no header.
 */
export function withUnit(value: number, unit?: string): string {
  if (unit === undefined || unit.trim() === '' || isPercentUnit(unit)) return formatValue(value, unit)
  return `${formatValue(value)} ${unit.trim()}`
}

export function formatValue(value: number, unit?: string): string {
  if (!Number.isFinite(value)) return '-'
  const abs = Math.abs(value)
  let text: string
  if (abs >= 1e15) text = trimZeros(value.toPrecision(3))
  else if (abs >= 1e4) text = compact(value)
  else if (abs >= 100) text = groupThousands(String(Math.round(value)))
  else if (abs === 0) text = '0'
  else text = trimZeros(value.toPrecision(3))
  return text + unitSuffix(unit)
}

function compact(value: number): string {
  const abs = Math.abs(value)
  const i = COMPACT.findIndex(([d]) => abs >= d)
  let idx = i < 0 ? COMPACT.length - 1 : i
  let text = trimZeros((value / COMPACT[idx]![0]).toPrecision(3))
  // 999,999 rounds to 1000K: say 1M instead.
  if (Math.abs(Number(text)) >= 1000 && idx > 0) {
    idx -= 1
    text = trimZeros((value / COMPACT[idx]![0]).toPrecision(3))
  }
  return text + COMPACT[idx]![1]
}

/** Decimals `x` needs, at most `max`. Relative tolerance: 1e-8 needs 8, not 0. */
function decimalsOf(x: number, max = 6): number {
  if (!(x > 0) || !Number.isFinite(x)) return 0
  for (let d = 0; d <= max; d++) {
    const scaled = x * 10 ** d
    const whole = Math.round(scaled)
    if (whole >= 1 && Math.abs(scaled - whole) < 1e-6 * scaled) return d
  }
  return max
}

function trimZeros(text: string): string {
  const [mantissa, exponent] = text.split('e')
  let m = mantissa!
  if (m.includes('.')) m = m.replace(/0+$/, '').replace(/\.$/, '')
  return exponent === undefined ? m : `${m}e${exponent.replace('+', '')}`
}

/** `1234567.5` to `1,234,567.5`. */
export function groupThousands(text: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(text)
  if (!m) return text
  return m[1]! + m[2]!.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (m[3] ?? '')
}
