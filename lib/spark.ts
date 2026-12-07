// A sparkline: one block character per cell, low to high. Also the rows of a
// sparkline chart: one line per series over the chart's shared x window.
import { chartWindow, clipPoints, lastValue, pickSeries, resample } from './downsample'
import { formatValue, withUnit } from './scale'
import { seriesStats } from './summary'
import type { ChartData, Point } from './types'

/** The eight levels, U+2581 to U+2588. */
export const SPARK_BLOCKS: readonly string[] = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█']

/**
 * `values` as at most `width` block characters (longer input is averaged
 * into `width` buckets; shorter input keeps one cell per value). A null is a
 * space. The scale runs from `min` to `max` (default the values' own); a
 * flat line is the lowest block at zero, else the middle one.
 */
export function sparkline(values: readonly (number | null)[], width: number, opts: { readonly min?: number; readonly max?: number } = {}): string {
  const w = Math.max(0, Math.floor(Number.isFinite(width) ? width : 0))
  if (w === 0) return ''
  const cells = resample(values, w)
  let lo = opts.min ?? Infinity
  let hi = opts.max ?? -Infinity
  if (opts.min === undefined || opts.max === undefined) {
    for (const v of cells) {
      if (v === null) continue
      if (opts.min === undefined && v < lo) lo = v
      if (opts.max === undefined && v > hi) hi = v
    }
  }
  return cells
    .map(v => {
      if (v === null) return ' '
      if (!(hi > lo)) return v === 0 ? SPARK_BLOCKS[0]! : SPARK_BLOCKS[3]!
      const level = Math.round(((v - lo) / (hi - lo)) * 7)
      return SPARK_BLOCKS[Math.min(7, Math.max(0, level))]!
    })
    .join('')
}

/**
 * A series' points as `width` cells across [from, to] by x, so rows of
 * different series line up. A cell holding points is their mean; an empty
 * cell between two points takes the nearer one's value, the earlier on a tie
 * (a sparse series stays one line, each value centered on its x); a null
 * point is a gap reaching halfway to its neighbors; cells before the first
 * point or after the last are null.
 */
export function bucketByX(points: readonly Point[], from: number, to: number, width: number): (number | null)[] {
  const w = Math.max(0, Math.floor(Number.isFinite(width) ? width : 0))
  const out: (number | null)[] = new Array<number | null>(w).fill(null)
  if (w === 0) return out
  const span = to - from
  const cellOf = (t: number) => (span > 0 ? Math.min(w - 1, Math.max(0, Math.floor(((t - from) / span) * w))) : 0)
  const sums = new Array<number>(w).fill(0)
  const counts = new Array<number>(w).fill(0)
  // The cell each point lands in, and whether it ends a run (a null).
  const marks: { cell: number; value: number | null }[] = []
  for (const [t, v] of points) {
    if (!Number.isFinite(t) || t < from || t > to) continue
    const cell = cellOf(t)
    if (typeof v === 'number' && Number.isFinite(v)) {
      sums[cell] = sums[cell]! + v
      counts[cell] = counts[cell]! + 1
      marks.push({ cell, value: v })
    } else {
      marks.push({ cell, value: null })
    }
  }
  for (let i = 0; i < w; i++) if (counts[i]! > 0) out[i] = sums[i]! / counts[i]!
  // Fill the empty cells between consecutive points from the nearer one.
  for (let k = 1; k < marks.length; k++) {
    const prev = marks[k - 1]!
    const next = marks[k]!
    const left = prev.value === null ? null : (out[prev.cell] ?? prev.value)
    const right = next.value === null ? null : (out[next.cell] ?? next.value)
    for (let c = prev.cell + 1; c < next.cell; c++) {
      if (counts[c] === 0) out[c] = c - prev.cell <= next.cell - c ? left : right
    }
  }
  return out
}

export type SparkRow = {
  readonly name: string
  /** Palette slot of the series, for its color. */
  readonly slot: number
  readonly spark: string
  /** The last value, formatted in the series' unit (else the chart's). Empty when it has none. */
  readonly last: string
  /** `min to max`, formatted likewise. Empty when it has no values. */
  readonly range: string
}

export type SparkRows = {
  readonly rows: readonly SparkRow[]
  /** Series left out (beyond `maxRows`, the smallest by average). */
  readonly hidden: number
  readonly nameWidth: number
  readonly sparkWidth: number
  readonly lastWidth: number
  /** 0 when the range column was dropped for room. */
  readonly rangeWidth: number
}

/**
 * The rows of a sparkline chart `columns` wide: `name  spark  last  min to max`,
 * one per series (at most `maxRows`, the largest by average, in input order),
 * each sparkline scaled to its own min and max across the shared window.
 * Columns shrink in this order to fit: the range column goes, then names
 * shorten to 8 characters.
 */
export function sparklineRows(data: ChartData, columns: number, maxRows = 20): SparkRows {
  const all = Array.isArray(data?.series) ? data.series : []
  const { drawn, hidden } = pickSeries(all, Math.max(1, Math.floor(maxRows)))
  const span = chartWindow(data, drawn)
  const width = Math.max(10, Math.floor(Number.isFinite(columns) ? columns : 80))
  const parts = drawn.map((s, i) => {
    const unit = s.unit ?? data.unit
    const clipped = span === undefined ? [] : clipPoints(s.points, span.from, span.to)
    const st = seriesStats({ name: s.name, points: clipped })
    const lastV = lastValue(clipped)
    return {
      name: s.name,
      slot: typeof s.slot === 'number' ? s.slot : i,
      points: clipped,
      last: lastV === undefined ? '' : withUnit(lastV, unit),
      range: st === undefined ? '' : `${formatValue(st.min, unit)} to ${withUnit(st.max, unit)}`,
    }
  })
  const lastWidth = Math.max(0, ...parts.map(p => p.last.length))
  let rangeWidth = Math.max(0, ...parts.map(p => p.range.length))
  let nameWidth = Math.min(18, Math.max(1, ...parts.map(p => p.name.length)))
  const sparkFor = () => width - nameWidth - 1 - 1 - lastWidth - (rangeWidth > 0 ? 2 + rangeWidth : 0)
  if (sparkFor() < 16) rangeWidth = 0
  if (sparkFor() < 16) nameWidth = Math.min(nameWidth, 8)
  const sparkWidth = Math.max(4, Math.min(100, sparkFor()))
  const rows = parts.map(p => ({
    name: p.name.length > nameWidth ? `${p.name.slice(0, Math.max(1, nameWidth - 1))}.` : p.name,
    slot: p.slot,
    spark: span === undefined ? '' : sparkline(bucketByX(p.points, span.from, span.to, sparkWidth), sparkWidth),
    last: p.last,
    range: rangeWidth > 0 ? p.range : '',
  }))
  return { rows, hidden, nameWidth, sparkWidth, lastWidth, rangeWidth }
}
