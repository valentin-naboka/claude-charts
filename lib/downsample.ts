// Fewer points and fewer series, without lying: min-max downsampling keeps
// spikes, resample averages for sparklines, and topSeries keeps each kept
// series on its own palette slot so filtering never repaints the survivors.
import { MAX_SERIES } from './palette'
import type { ChartData, Point, Series } from './types'

/**
 * At most about `maxPoints` points: each bucket of consecutive points keeps
 * its lowest and highest value in time order, so spikes survive. A bucket
 * holding a null keeps one null, so gaps survive too. Returns a copy.
 */
export function downsampleMinMax(points: readonly Point[], maxPoints: number): Point[] {
  const limit = Math.max(2, Math.floor(maxPoints))
  if (points.length <= limit) return points.slice()
  const buckets = Math.max(1, Math.floor(limit / 2))
  const size = points.length / buckets
  const out: Point[] = []
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * size)
    const end = Math.min(points.length, Math.floor((b + 1) * size))
    let lo: Point | undefined
    let hi: Point | undefined
    let gap: Point | undefined
    for (let i = start; i < end; i++) {
      const p = points[i]!
      if (p[1] === null || !Number.isFinite(p[1])) {
        gap ??= [p[0], null]
        continue
      }
      if (lo === undefined || p[1] < lo[1]!) lo = p
      if (hi === undefined || p[1] > hi[1]!) hi = p
    }
    const kept = [lo, hi, gap].filter((p): p is Point => p !== undefined)
    kept.sort((x, y) => x[0] - y[0])
    for (const p of kept) if (out[out.length - 1] !== p) out.push(p)
  }
  return out
}

/** `width` averages of consecutive values (null when a bucket has none); fewer values than `width` come back as they are. */
export function resample(values: readonly (number | null)[], width: number): (number | null)[] {
  const w = Math.max(0, Math.floor(width))
  if (values.length <= w) return values.map(v => (v === null || !Number.isFinite(v) ? null : v))
  const out: (number | null)[] = []
  const size = values.length / w
  for (let b = 0; b < w; b++) {
    let sum = 0
    let count = 0
    for (let i = Math.floor(b * size); i < Math.min(values.length, Math.floor((b + 1) * size)); i++) {
      const v = values[i]
      if (v === null || v === undefined || !Number.isFinite(v)) continue
      sum += v
      count++
    }
    out.push(count > 0 ? sum / count : null)
  }
  return out
}

/** Mean of a series' finite values, or -Infinity when it has none. */
export function seriesMean(series: Series): number {
  let sum = 0
  let count = 0
  for (const [, v] of series.points) {
    if (v === null || !Number.isFinite(v)) continue
    sum += v
    count++
  }
  return count > 0 ? sum / count : -Infinity
}

/**
 * Keeps the `n` series with the largest mean, in their original order, and
 * pins each one's palette slot: its own `slot`, else its original index when
 * under 8, else the lowest slot still free. `hidden` counts the dropped ones.
 */
export function topSeries(data: ChartData, n: number): { data: ChartData; hidden: number } {
  const keep = Math.max(0, Math.floor(n))
  const ranked = data.series
    .map((s, i) => ({ i, mean: seriesMean(s) }))
    .sort((a, b) => b.mean - a.mean || a.i - b.i)
    .slice(0, keep)
    .map(r => r.i)
    .sort((a, b) => a - b)
  const used = new Set<number>()
  const slots = new Map<number, number>()
  for (const i of ranked) {
    const own = data.series[i]!.slot
    const slot = own ?? (i < MAX_SERIES ? i : undefined)
    if (slot !== undefined && !used.has(slot % MAX_SERIES)) {
      slots.set(i, slot)
      used.add(slot % MAX_SERIES)
    }
  }
  for (const i of ranked) {
    if (slots.has(i)) continue
    let free = 0
    while (used.has(free) && free < MAX_SERIES) free++
    slots.set(i, free % MAX_SERIES)
    used.add(free % MAX_SERIES)
  }
  const series = ranked.map(i => ({ ...data.series[i]!, slot: slots.get(i)! }))
  return { data: { ...data, series }, hidden: data.series.length - series.length }
}

/**
 * The series a renderer draws: all of them when there are at most `max`,
 * else the `max` with the largest mean (topSeries: original order, palette
 * slots pinned). `hidden` counts the rest.
 */
export function pickSeries(series: readonly Series[], max: number): { drawn: readonly Series[]; hidden: number } {
  if (series.length <= max) return { drawn: series, hidden: 0 }
  const top = topSeries({ title: '', series, from: 0, to: 0 }, max)
  return { drawn: top.data.series, hidden: top.hidden }
}

/** The window to draw: the data's from/to when to > from, else its points' time extent (a single time gets a minute around it). Undefined without points. */
export function chartWindow(data: Pick<ChartData, 'from' | 'to'>, series: readonly Series[]): { from: number; to: number } | undefined {
  if (Number.isFinite(data?.from) && Number.isFinite(data?.to) && data.to > data.from) return { from: data.from, to: data.to }
  let lo = Infinity
  let hi = -Infinity
  for (const s of series) {
    for (const p of Array.isArray(s?.points) ? s.points : []) {
      const t = p?.[0]
      if (typeof t !== 'number' || !Number.isFinite(t)) continue
      lo = Math.min(lo, t)
      hi = Math.max(hi, t)
    }
  }
  if (lo > hi) return undefined
  return hi > lo ? { from: lo, to: hi } : { from: lo - 30_000, to: hi + 30_000 }
}

/** Points inside [from, to] with finite times, values finite or null (NaN and Infinity become null), sorted by time. A copy. */
export function clipPoints(points: readonly Point[], from: number, to: number): Point[] {
  const out: Point[] = []
  for (const p of Array.isArray(points) ? points : []) {
    const t = p?.[0]
    if (typeof t !== 'number' || !Number.isFinite(t) || t < from || t > to) continue
    const v = p[1]
    out.push([t, typeof v === 'number' && Number.isFinite(v) ? v : null])
  }
  return out.sort((a, b) => a[0] - b[0])
}

/** The last non-null value, or undefined. */
export function lastValue(points: readonly Point[]): number | undefined {
  for (let i = points.length - 1; i >= 0; i--) {
    const v = points[i]?.[1]
    if (typeof v === 'number' && Number.isFinite(v)) return v
  }
  return undefined
}
