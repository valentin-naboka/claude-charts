// Numbers a model can read: per series min, avg, max (and when), last.
import { chartWindow } from './downsample'
import { stripControls } from './text'
import { formatValue, isPercentUnit } from './scale'
import { clockLabel, DAY, dateTimeLabel, localOffsetMin, rangeLabel, utcOffsetLabel } from './time'
import type { ChartData, Series } from './types'

export type SeriesStats = {
  readonly name: string
  /** Finite values counted. */
  readonly count: number
  readonly min: number
  readonly max: number
  readonly avg: number
  readonly last: number
  readonly minAt: number
  readonly maxAt: number
  readonly lastAt: number
}

/**
 * Stats over a series' finite values within [from, to] (bounds optional);
 * undefined when there is none. The points need not be in time order: a min
 * or max held more than once is placed at its earliest time, and `last` is the
 * value at the latest time. Nothing is copied, so a long series costs no memory.
 */
export function seriesStats(series: Series, from = -Infinity, to = Infinity): SeriesStats | undefined {
  let count = 0
  let sum = 0
  let min = Infinity
  let max = -Infinity
  let minAt = 0
  let maxAt = 0
  let last = 0
  let lastAt = -Infinity
  const points = Array.isArray(series?.points) ? series.points : []
  for (let i = 0; i < points.length; i++) {
    const t = points[i]?.[0]
    const v = points[i]?.[1]
    if (typeof v !== 'number' || !Number.isFinite(v) || typeof t !== 'number' || !Number.isFinite(t) || t < from || t > to) continue
    count++
    sum += v
    if (v < min || (v === min && t < minAt)) {
      min = v
      minAt = t
    }
    if (v > max || (v === max && t < maxAt)) {
      max = v
      maxAt = t
    }
    if (t >= lastAt) {
      last = v
      lastAt = t
    }
  }
  if (count === 0) return undefined
  return { name: series.name, count, min, max, avg: sum / count, last, minAt, maxAt, lastAt }
}

/**
 * A compact text summary, at most `maxChars` (default 1500): a header (title,
 * unit, window in local time with its UTC offset, or the x range when x is
 * `number`, points per series, note, truncation, and with `markDataNames`
 * whether the series names come from the data), then one line per series,
 * `name: min .., avg .., max .. at HH:MM (or x=..), last ..` in the series'
 * own unit when it has one, then how many series did not fit.
 */
export function summarize(data: ChartData, opts: { readonly maxChars?: number; readonly offsetMin?: number; readonly markDataNames?: boolean } = {}): string {
  const maxChars = Math.max(200, Math.floor(opts.maxChars ?? 1500))
  const series: readonly Series[] = Array.isArray(data?.series) ? data.series : []
  const span = chartWindow(data, series)
  const title = clip(String(data?.title ?? 'Chart'), 120)
  const unit = data?.unit && !isPercentUnit(data.unit) ? ` (${clip(data.unit, 40)})` : isPercentUnit(data?.unit) ? ' (%)' : ''
  if (span === undefined) return `${title}${unit}: no data.`
  const off = opts.offsetMin ?? localOffsetMin(span.to)
  const stats = series.map(s => seriesStats(s, span.from, span.to))
  const points = Math.max(0, ...stats.map(s => s?.count ?? 0))
  const isNumberX = data.x === 'number'
  const window = isNumberX ? `x ${formatValue(span.from)} to ${formatValue(span.to)}` : `${rangeLabel(span.from, span.to, off)} local (${utcOffsetLabel(off)})`
  const head = [`${title}${unit}, ${window}, ${points} ${points === 1 ? 'point' : 'points'} per series.`]
  if (data.truncated) head.push('Truncated: some rows were not returned, so the chart may miss the latest values.')
  if (data.note) head.push(clip(data.note, 300))
  // A source may name a series with text meant for the model: the model is told whose names these are.
  if (opts.markDataNames === true && data.namesFromData === true && series.length > 0) head.push('Series names come from the data.')
  const at = (t: number) => (isNumberX ? `x=${formatValue(t)}` : span.to - span.from > DAY ? dateTimeLabel(t, off) : clockLabel(t, { offsetMin: off }))
  const lines: string[] = []
  let used = head.join('\n').length
  let shown = 0
  for (let i = 0; i < series.length; i++) {
    const s = stats[i]
    const name = clip(seriesLabel(series[i]!, data.unit), 60)
    const u = series[i]!.unit ?? data.unit
    const line =
      s === undefined
        ? `${name}: no values`
        : `${name}: min ${formatValue(s.min, u)}, avg ${formatValue(s.avg, u)}, max ${formatValue(s.max, u)} at ${at(s.maxAt)}, last ${formatValue(s.last, u)}`
    const reserve = i < series.length - 1 ? 40 : 0
    if (used + 1 + line.length + reserve > maxChars) break
    lines.push(line)
    used += 1 + line.length
    shown++
  }
  if (shown < series.length) lines.push(`+${series.length - shown} more series not listed.`)
  if (series.length === 0) lines.push('No series.')
  const text = [...head, ...lines].join('\n')
  return text.length <= maxChars ? text : text.slice(0, maxChars - 1) + '.'
}

/**
 * A series' name, with its own unit in parentheses when that differs from the
 * chart's and formatValue does not already print it (it prints only `%`).
 */
export function seriesLabel(s: Pick<Series, 'name' | 'unit'>, chartUnit?: string): string {
  const u = s.unit?.trim()
  if (u === undefined || u === '' || u === chartUnit?.trim() || isPercentUnit(u)) return s.name
  return `${s.name} (${u})`
}

/** One line describing the chart, such as an alt text: the title and each series' last value and range, at most `maxChars` (default 240). */
export function describeChart(data: ChartData, maxChars = 240): string {
  const series: readonly Series[] = Array.isArray(data?.series) ? data.series : []
  const span = chartWindow(data, series)
  const parts = series.map(s => {
    const st = span ? seriesStats(s, span.from, span.to) : undefined
    const label = seriesLabel(s, data.unit)
    if (st === undefined) return `${label} no data`
    const u = s.unit ?? data.unit
    return `${label} ${formatValue(st.last, u)} (${formatValue(st.min, u)} to ${formatValue(st.max, u)})`
  })
  // An alt holding a control character (a NUL in a series name) makes a surface refuse the whole tree.
  const text = stripControls(`${String(data?.title ?? 'Chart')}: ${parts.length > 0 ? parts.join(', ') : 'no data'}`)
  const limit = Math.max(20, Math.floor(maxChars))
  return text.length <= limit ? text : text.slice(0, limit - 1) + '.'
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + '.' : text
}
