// A whole line chart in one Raster: legend row, y-axis gutter, braille plot
// (2x4 dots per cell) and a time-label row. One blit repaints all of it.
// Every cell holds a code point from a short whitelist; text is sanitized.
import { encodeU32LE } from './base64'
import { AXIS, INK, MAX_SERIES, seriesColor, slotOf, TERMINAL_DEFAULT } from './palette'
import { formatTick, formatValue, isPercentUnit, niceTicks, rowAxis, rowPosition, valueExtent, withUnit } from './scale'
import { DAY, MINUTE, timeTicks } from './time'
import { chartWindow, clipPoints, lastValue, pickSeries } from './downsample'
import { describeError } from './types'
import type { ChartData, Series } from './types'

export const RASTER_MAX_COLUMNS = 512
export const RASTER_MAX_ROWS = 256

export type BrailleOptions = {
  readonly columns: number
  readonly rows: number
  /** Draw the legend row. Default true; needs at least 3 rows. */
  readonly legend?: boolean
  /** Series to draw, 1 to 8. With more, the ones with the largest mean are drawn (pickSeries) and the rest counted in `hidden`. Default 8. */
  readonly maxSeries?: number
  /** Minutes east of UTC for time labels. Default: the environment's zone. */
  readonly offsetMin?: number
}

export type BrailleLayout = {
  /** Row 0 when the legend is drawn. */
  readonly legendRow?: number
  /** First braille row. */
  readonly plotTop: number
  /** Braille rows. */
  readonly plotRows: number
  /** Columns left of the plot: tick labels, a space, the axis rule. 0 when too narrow. */
  readonly gutter: number
  /** The time-label row (the last row) when drawn. */
  readonly axisRow?: number
}

export type BrailleFrame = {
  readonly columns: number
  readonly rows: number
  /** RasterProps.cells: base64 of columns x rows little-endian u32 triplets [codePoint, fg, bg], row-major. */
  readonly cells: string
  /** The same grid as plain text, one string of `columns` characters per row. */
  readonly lines: readonly string[]
  readonly layout: BrailleLayout
  /** Series not drawn (over maxSeries). The legend's `+N more` also counts drawn series it had no room to name. */
  readonly hidden: number
}

/** Code points a Raster cell may hold here: printable ASCII, box drawing, block elements, braille. */
export function isRasterCodePoint(cp: number): boolean {
  return (cp >= 0x20 && cp <= 0x7e) || (cp >= 0x2500 && cp <= 0x259f) || (cp >= 0x2800 && cp <= 0x28ff)
}

const REPLACEMENTS: Readonly<Record<string, string>> = {
  '—': '-',
  '–': '-',
  '−': '-',
  '‐': '-',
  '‘': "'",
  '’': "'",
  '“': '"',
  '”': '"',
  '…': '.',
  '×': 'x',
  '·': '.',
  'µ': 'u',
  '°': 'o',
  ' ': ' ',
  '\t': ' ',
  '\n': ' ',
  '\r': ' ',
}

/** `text` with every character a Raster cell may hold: common punctuation to ASCII, anything else to `?`. One cell per character. */
export function rasterText(text: string): string {
  let out = ''
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0)!
    out += isRasterCodePoint(cp) ? ch : (REPLACEMENTS[ch] ?? '?')
  }
  return out
}

/** The bit of braille dot (x 0-1, y 0-3) in a cell: U+2800 + the OR of a cell's bits. */
export function brailleBit(x: number, y: number): number {
  return DOT_BITS[(x & 1) * 4 + (y & 3)]!
}

const DOT_BITS = [0x01, 0x02, 0x04, 0x40, 0x08, 0x10, 0x20, 0x80]
const SPACE = 0x20
const SWATCH = 0x2501 // ━
const AXIS_TICK = 0x2524 // ┤
const AXIS_LINE = 0x2502 // │

class Grid {
  readonly cp: Uint32Array
  readonly fg: Uint32Array
  constructor(
    readonly columns: number,
    readonly rows: number,
  ) {
    this.cp = new Uint32Array(columns * rows).fill(SPACE)
    this.fg = new Uint32Array(columns * rows).fill(INK)
  }
  put(col: number, row: number, cp: number, fg: number): void {
    if (col < 0 || row < 0 || col >= this.columns || row >= this.rows) return
    const i = row * this.columns + col
    this.cp[i] = isRasterCodePoint(cp) ? cp : 0x3f
    this.fg[i] = fg
  }
  /** Writes sanitized text from `col`, clipped at `end` (default the row end); returns the column after it. */
  text(col: number, row: number, text: string, fg: number, end = this.columns): number {
    let c = col
    for (const ch of rasterText(text)) {
      if (c >= end) break
      this.put(c, row, ch.charCodeAt(0), fg)
      c++
    }
    return c
  }
  frame(layout: BrailleLayout, hidden: number): BrailleFrame {
    const words = new Uint32Array(this.columns * this.rows * 3)
    for (let i = 0; i < this.cp.length; i++) {
      words[i * 3] = this.cp[i]!
      words[i * 3 + 1] = this.fg[i]!
      words[i * 3 + 2] = TERMINAL_DEFAULT
    }
    const lines: string[] = []
    for (let r = 0; r < this.rows; r++) {
      lines.push(String.fromCharCode(...this.cp.subarray(r * this.columns, (r + 1) * this.columns)))
    }
    return { columns: this.columns, rows: this.rows, cells: encodeU32LE(words), lines, layout, hidden }
  }
}

/**
 * A message in a frame of the given size (word-wrapped, centered), so a
 * plugin can blit an error or "loading" into a mounted Raster without a resize.
 */
export function renderBrailleMessage(message: string, opts: { readonly columns: number; readonly rows: number }): BrailleFrame {
  const columns = clampInt(opts.columns, 1, RASTER_MAX_COLUMNS)
  const rows = clampInt(opts.rows, 1, RASTER_MAX_ROWS)
  const grid = new Grid(columns, rows)
  const wrapped = wrap(rasterText(message), columns).slice(0, rows)
  const first = Math.max(0, Math.floor((rows - wrapped.length) / 2))
  wrapped.forEach((line, i) => grid.text(Math.max(0, Math.floor((columns - line.length) / 2)), first + i, line, INK))
  return grid.frame({ plotTop: 0, plotRows: rows, gutter: 0 }, 0)
}

function wrap(text: string, width: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(' ').filter(w => w !== '')) {
    let w = word
    while (w.length > width) {
      if (line !== '') {
        lines.push(line)
        line = ''
      }
      lines.push(w.slice(0, width))
      w = w.slice(width)
    }
    if (line === '') line = w
    else if (line.length + 1 + w.length <= width) line += ' ' + w
    else {
      lines.push(line)
      line = w
    }
  }
  if (line !== '') lines.push(line)
  return lines.length > 0 ? lines : ['']
}

/**
 * Draws `data` into a columns x rows Raster (clamped to 512 x 256). Rows, top
 * to bottom: the legend (row 0, when on and rows >= 3: a colored `━` swatch,
 * the series name and its last value per series, then `+N more` and the
 * unit), the braille plot (a gutter of tick labels and a `┤`/`│` axis rule on
 * the left), and the time-label row (the last row, when rows >= 2). Every
 * tick label sits on the row of the value it names. Never throws: bad or
 * empty data draws a message frame of the same size.
 */
export function renderBrailleChart(data: ChartData, opts: BrailleOptions): BrailleFrame {
  const columns = clampInt(opts.columns, 1, RASTER_MAX_COLUMNS)
  const rows = clampInt(opts.rows, 1, RASTER_MAX_ROWS)
  try {
    return drawChart(data, opts, columns, rows)
  } catch (e) {
    return renderBrailleMessage(`Chart failed: ${describeError(e)}`, { columns, rows })
  }
}

function drawChart(data: ChartData, opts: BrailleOptions, columns: number, rows: number): BrailleFrame {
  const maxSeries = clampInt(opts.maxSeries ?? MAX_SERIES, 1, MAX_SERIES)
  const all: readonly Series[] = Array.isArray(data?.series) ? data.series : []
  const { drawn, hidden } = pickSeries(all, maxSeries)
  const span = chartWindow(data, drawn)
  if (span === undefined) return renderBrailleMessage('No data in this range.', { columns, rows })
  const { from, to } = span
  const clipped = drawn.map(s => clipPoints(s.points, from, to))
  const extent = valueExtent(clipped.map((points, i) => ({ name: drawn[i]!.name, points })))
  if (extent === undefined) return renderBrailleMessage('No data in this range.', { columns, rows })

  const legendRow = (opts.legend ?? true) && rows >= 3 ? 0 : undefined
  const axisRow = rows >= 2 ? rows - 1 : undefined
  const plotTop = legendRow === undefined ? 0 : 1
  const plotRows = rows - plotTop - (axisRow === undefined ? 0 : 1)
  const axis = rowAxis(extent.lo, extent.hi, plotRows, { maxTicks: plotRows >= 12 ? 6 : 5 })
  const percent = isPercentUnit(data.unit)
  const absMax = Math.max(Math.abs(axis.min), Math.abs(axis.max))
  const labels = axis.ticks.map(t => formatTick(t.value, axis.step, absMax) + (percent ? '%' : ''))
  const labelWidth = Math.max(0, ...labels.map(l => l.length))
  const gutter = columns - (labelWidth + 2) >= 4 ? labelWidth + 2 : 0
  const plotCols = columns - gutter
  const grid = new Grid(columns, rows)

  // Plot: each series into its own dot mask. A cell has one color, so a cell
  // two series share shows only the dots of the one with more dots there (a
  // later series wins a tie): the other line gets a short gap, never the
  // wrong color.
  const dotW = plotCols * 2
  const dotH = plotRows * 4
  const xDot = (t: number) => clampInt(Math.round(((t - from) / (to - from)) * (dotW - 1)), 0, dotW - 1)
  const yDot =
    plotRows === 1
      ? (v: number) => clampInt(Math.round((1 - fraction(v, axis.min, axis.max)) * 3), 0, 3)
      : (v: number) => clampInt(Math.round(rowPosition(axis, v) * 4 + 1.5), 0, dotH - 1)
  const bits = new Uint8Array(plotCols * plotRows)
  const owner = new Int16Array(plotCols * plotRows).fill(-1)
  const ownerDots = new Uint8Array(plotCols * plotRows)
  clipped.forEach((points, s) => {
    const mask = new Uint8Array(plotCols * plotRows)
    const set = (x: number, y: number) => {
      const cell = (y >> 2) * plotCols + (x >> 1)
      mask[cell] = mask[cell]! | DOT_BITS[(x & 1) * 4 + (y & 3)]!
    }
    let prev: [number, number] | undefined
    for (const [t, v] of points) {
      if (v === null) {
        prev = undefined
        continue
      }
      const x = xDot(t)
      const y = yDot(v)
      if (prev === undefined) set(x, y)
      else line(prev[0], prev[1], x, y, set)
      prev = [x, y]
    }
    for (let i = 0; i < mask.length; i++) {
      const m = mask[i]!
      if (m === 0) continue
      const dots = popcount(m)
      if (dots >= ownerDots[i]!) {
        owner[i] = s
        ownerDots[i] = dots
        bits[i] = m
      }
    }
  })
  for (let r = 0; r < plotRows; r++) {
    for (let c = 0; c < plotCols; c++) {
      const i = r * plotCols + c
      if (bits[i] === 0) continue
      grid.put(gutter + c, plotTop + r, 0x2800 | bits[i]!, seriesColor(slotOf(drawn[owner[i]!]!, owner[i]!)))
    }
  }

  // Gutter: labels right-aligned, a space, then the axis rule from the top tick to the bottom one.
  if (gutter > 0) {
    const tickRows = new Map(axis.ticks.map((t, i) => [Math.round(t.row), labels[i]!]))
    const firstRow = Math.round(axis.ticks[0]!.row)
    const lastRow = Math.round(axis.ticks[axis.ticks.length - 1]!.row)
    for (let r = firstRow; r <= lastRow; r++) {
      const label = tickRows.get(r)
      grid.put(gutter - 1, plotTop + r, label === undefined ? AXIS_LINE : AXIS_TICK, AXIS)
      if (label !== undefined) grid.text(labelWidth - label.length, plotTop + r, label, INK, gutter - 1)
    }
  }

  // X labels (clock times, or numbers when x is `number`), centered under their dot column, skipped where they would touch.
  if (axisRow !== undefined) {
    const ticks = data.x === 'number' ? numberTicks(from, to, plotCols) : timeLabelTicks(from, to, plotCols, opts.offsetMin)
    let free = 0
    for (const tick of ticks) {
      const label = rasterText(tick.label)
      const center = gutter + Math.floor(xDot(tick.t) / 2)
      const start = Math.min(columns - label.length, Math.max(0, center - Math.floor(label.length / 2)))
      if (start < free || start < 0) continue
      grid.text(start, axisRow, label, INK)
      free = start + label.length + 2
    }
  }

  if (legendRow !== undefined) {
    const items = drawn.map((s, i) => ({
      color: seriesColor(slotOf(s, i)),
      name: rasterText(s.name),
      value: lastValue(clipped[i]!),
    }))
    drawLegend(grid, legendRow, items, hidden, data.unit)
  }

  return grid.frame(
    {
      ...(legendRow !== undefined ? { legendRow } : {}),
      plotTop,
      plotRows,
      gutter,
      ...(axisRow !== undefined ? { axisRow } : {}),
    },
    hidden,
  )
}

type LegendItem = { readonly color: number; readonly name: string; readonly value: number | undefined }

/** Clock-time ticks for a plot `plotCols` cells wide: fewer when the labels are long (days, seconds). */
function timeLabelTicks(from: number, to: number, plotCols: number, offsetMin?: number): { t: number; label: string }[] {
  const span = to - from
  const labelLen = span > DAY ? 11 : span < 5 * MINUTE ? 8 : 5
  return timeTicks(from, to, Math.max(1, Math.floor(plotCols / (labelLen + 5))), offsetMin)
}

/** Round-number ticks inside [from, to] for a plain numeric x axis, labelled like the y axis. */
function numberTicks(from: number, to: number, plotCols: number): { t: number; label: string }[] {
  if (!(to > from)) return [{ t: from, label: formatValue(from) }]
  const nice = niceTicks(from, to, Math.max(2, Math.floor(plotCols / 10)), false)
  const absMax = Math.max(Math.abs(from), Math.abs(to))
  return nice.ticks.filter(t => t >= from && t <= to).map(t => ({ t, label: formatTick(t, nice.step, absMax) }))
}

/**
 * Draws the legend into `row`: each series' swatch, name and last value with
 * its unit (`p95 103 ms`, `user 15.8%`). Shortens names, then drops values,
 * then trailing items (counted in `+N more` with the `hidden` ones) until it fits.
 */
function drawLegend(grid: Grid, row: number, items: readonly LegendItem[], hidden: number, unit: string | undefined): void {
  const width = grid.columns
  const valueText = (item: LegendItem) => (item.value === undefined ? '' : rasterText(withUnit(item.value, unit)))
  const layout = (count: number, maxName: number, withValues: boolean) => {
    const parts = items.slice(0, count).map(item => {
      const name = item.name.length > maxName ? item.name.slice(0, Math.max(1, maxName - 1)) + '.' : item.name
      const value = withValues ? valueText(item) : ''
      return { item, text: value === '' ? name : `${name} ${value}` }
    })
    const more = hidden + items.length - count
    const tail = more > 0 ? [`+${more} more`] : []
    const total = parts.reduce((n, p) => n + 2 + p.text.length, 0) + Math.max(0, parts.length - 1) * 2 + tail.reduce((n, t) => n + 2 + t.length, 0)
    return { parts, tail, total }
  }
  // Preference: everything; then shorter names (6+); then names alone; then fewer items.
  const longest = Math.max(1, ...items.map(i => i.name.length))
  const tries: [number, number, boolean][] = []
  for (let count = items.length; count >= 1; count--) {
    for (let m = longest; m >= Math.min(6, longest); m--) tries.push([count, m, true])
    for (let m = longest; m >= Math.min(4, longest); m--) tries.push([count, m, false])
  }
  let chosen = layout(items.length, longest, true)
  for (const [count, maxName, withValues] of tries) {
    chosen = layout(count, maxName, withValues)
    if (chosen.total <= width) break
  }
  let col = 0
  chosen.parts.forEach((p, i) => {
    if (i > 0) col += 2
    grid.put(col, row, SWATCH, p.item.color)
    col = grid.text(col + 2, row, p.text, INK)
  })
  for (const t of chosen.tail) col = grid.text(col + 2, row, t, INK)
}

function line(x0: number, y0: number, x1: number, y1: number, set: (x: number, y: number) => void): void {
  const dx = Math.abs(x1 - x0)
  const sx = x0 < x1 ? 1 : -1
  const dy = -Math.abs(y1 - y0)
  const sy = y0 < y1 ? 1 : -1
  let err = dx + dy
  let x = x0
  let y = y0
  for (;;) {
    set(x, y)
    if (x === x1 && y === y1) return
    const e2 = 2 * err
    if (e2 >= dy) {
      err += dy
      x += sx
    }
    if (e2 <= dx) {
      err += dx
      y += sy
    }
  }
}

function popcount(b: number): number {
  let n = 0
  for (let v = b; v !== 0; v &= v - 1) n++
  return n
}

function fraction(v: number, lo: number, hi: number): number {
  return hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0.5
}

function clampInt(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, Math.floor(Number.isFinite(n) ? n : lo)))
}
