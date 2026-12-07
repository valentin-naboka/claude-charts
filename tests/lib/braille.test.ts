import { describe, expect, test } from 'bun:test'
import { decodeU32LE } from '../../lib/base64'
import { brailleBit, isRasterCodePoint, rasterText, renderBrailleChart, renderBrailleMessage } from '../../lib/braille'
import type { BrailleFrame } from '../../lib/braille'
import { AXIS, INK, SERIES_COLORS, TERMINAL_DEFAULT } from '../../lib/palette'
import type { ChartData } from '../../lib/types'
import { bigChart, cpuChart, cpuTotalChart, requestsChart } from './charts'

/** Decodes the cells and checks the invariants every frame must keep. */
function check(frame: BrailleFrame): { cp: number[]; fg: number[]; bg: number[] } {
  expect(frame.cells.length).toBe(16 * frame.columns * frame.rows)
  const words = decodeU32LE(frame.cells)
  expect(words.length).toBe(3 * frame.columns * frame.rows)
  const cp: number[] = []
  const fg: number[] = []
  const bg: number[] = []
  for (let i = 0; i < words.length; i += 3) {
    cp.push(words[i]!)
    fg.push(words[i + 1]!)
    bg.push(words[i + 2]!)
  }
  const colors = new Set([TERMINAL_DEFAULT, AXIS, ...SERIES_COLORS])
  for (const c of cp) {
    expect(c).toBeLessThanOrEqual(0xffff)
    expect(isRasterCodePoint(c)).toBe(true)
  }
  for (const c of fg) expect(colors.has(c)).toBe(true)
  for (const c of bg) expect(c).toBe(TERMINAL_DEFAULT)
  expect(frame.lines.length).toBe(frame.rows)
  frame.lines.forEach((line, r) => {
    expect(line.length).toBe(frame.columns)
    expect([...line].map(ch => ch.codePointAt(0))).toEqual(cp.slice(r * frame.columns, (r + 1) * frame.columns))
  })
  return { cp, fg, bg }
}

describe('braille', () => {
  test('dot bits follow the Unicode braille layout', () => {
    expect([0, 1, 2, 3].map(y => brailleBit(0, y))).toEqual([0x01, 0x02, 0x04, 0x40])
    expect([0, 1, 2, 3].map(y => brailleBit(1, y))).toEqual([0x08, 0x10, 0x20, 0x80])
  })

  test('top-left dot is U+2801, bottom-right is U+2880', () => {
    const data: ChartData = { title: 't', series: [{ name: 'a', points: [[0, 10], [1, null], [1000, 0]] }], from: 0, to: 1000 }
    const frame = renderBrailleChart(data, { columns: 2, rows: 1 })
    check(frame)
    expect(frame.layout).toEqual({ plotTop: 0, plotRows: 1, gutter: 0 })
    expect(frame.lines).toEqual(['⠁⢀'])
  })

  test('a cell two series share shows only the dots of the one with more there, in its color', () => {
    const a = { name: 'a', points: [[0, 10], [1000, 10]] as [number, number][] } // 2 dots: the top row (0x09)
    const b = { name: 'b', points: [[0, 0], [500, 5], [1000, 0]] as [number, number][] } // 3 dots: 0x40, 0x20, 0x80
    for (const series of [[a, b], [b, a]]) {
      const frame = renderBrailleChart({ title: 't', series, from: 0, to: 1000 }, { columns: 1, rows: 1 })
      const { cp, fg } = check(frame)
      expect(cp[0]).toBe(0x2800 | 0xe0)
      expect(fg[0]).toBe(SERIES_COLORS[series.indexOf(b)]!)
    }
    // A tie goes to the later series.
    const c = { name: 'c', points: [[0, 0], [1000, 0]] as [number, number][] } // 2 dots: the bottom row (0xc0)
    const tie = renderBrailleChart({ title: 't', series: [a, c], from: 0, to: 1000 }, { columns: 1, rows: 1 })
    expect(check(tie).cp[0]).toBe(0x2800 | 0xc0)
  })

  test('the requests chart: legend, gutter, plot, time row', () => {
    const frame = renderBrailleChart(requestsChart(), { columns: 80, rows: 12, offsetMin: 0 })
    const { cp, fg } = check(frame)
    expect(frame.layout).toEqual({ legendRow: 0, plotTop: 1, plotRows: 10, gutter: 7, axisRow: 11 })
    expect(frame.hidden).toBe(0)
    expect(frame.lines[0]).toStartWith('━ requests 1,073  ━ errors 15')
    expect(fg[0]).toBe(SERIES_COLORS[0]!)
    expect(fg[2]).toBe(INK)
    expect(fg[frame.lines[0]!.indexOf('━', 1)]).toBe(SERIES_COLORS[1]!)
    // Tick labels sit on their rows, right-aligned before the axis rule.
    expect(frame.lines.slice(1, 11).map(l => l.slice(0, 7))).toEqual(['1,500 ┤', '      │', '      │', '1,000 ┤', '      │', '      │', '  500 ┤', '      │', '      │', '    0 ┤'])
    expect(fg[1 * 80 + 6]).toBe(AXIS)
    expect(frame.lines[11]!.trim().split(/\s+/)).toEqual(['09:05', '09:10', '09:15', '09:20', '09:25', '09:30'])
    // Braille only in the plot area, in series colors.
    let dots = 0
    cp.forEach((c, i) => {
      if (c < 0x2800 || c > 0x28ff) return
      dots++
      const [row, col] = [Math.floor(i / 80), i % 80]
      expect(row).toBeGreaterThanOrEqual(1)
      expect(row).toBeLessThanOrEqual(10)
      expect(col).toBeGreaterThanOrEqual(7)
      expect(SERIES_COLORS.slice(0, 2)).toContain(fg[i]!)
    })
    expect(dots).toBeGreaterThan(100)
  })

  test('percent units: % on ticks and values, no unit text', () => {
    const frame = renderBrailleChart(cpuChart(), { columns: 100, rows: 14, offsetMin: 0 })
    check(frame)
    expect(frame.lines[0]).toBe('━ iowait 0.59%  ━ softirq 1.04%  ━ system 8.09%  ━ user 29.8%'.padEnd(100))
    expect(frame.lines.some(l => l.startsWith('20% ┤'))).toBe(true)
    expect(frame.lines.some(l => l.startsWith(' 0% ┤'))).toBe(true)
  })

  test('the legend shortens, then drops values, then items, and counts them', () => {
    const narrow = renderBrailleChart(cpuChart(), { columns: 40, rows: 6 })
    check(narrow)
    expect(narrow.lines[0]).toBe('━ iowait  ━ softirq  ━ system  ━ user'.padEnd(40))
    const tiny = renderBrailleChart(cpuChart(), { columns: 20, rows: 6 })
    check(tiny)
    expect(tiny.lines[0]).toMatch(/^━ iowait.*\+\d more/)
    const many = renderBrailleChart(bigChart(12, 50), { columns: 120, rows: 10 })
    check(many)
    expect(many.hidden).toBe(4)
    expect(many.lines[0]).toContain('more')
  })

  test('over 8 series, the largest by mean are drawn and keep their colors', () => {
    const frame = renderBrailleChart(bigChart(12, 50, 10), { columns: 160, rows: 10, maxSeries: 3 })
    const { fg } = check(frame)
    expect(frame.hidden).toBe(9)
    expect(frame.lines[0]).toStartWith('━ series-9-x')
    expect(frame.lines[0]).toContain('series-11-')
    expect(frame.lines[0]).toContain('+9 more')
    // series 9, 10, 11 are past slot 7, so they get the lowest free slots 0, 1, 2.
    expect(fg[0]).toBe(SERIES_COLORS[0]!)
  })

  test('text is sanitized to one cell per character', () => {
    expect(rasterText('a—b \u{1F680} 中文\tx…')).toBe('a-b ? ?? x.')
    const data: ChartData = { title: 't', unit: 'req/s × 10', series: [{ name: 'päge \u{1F525}', points: [[0, 1], [60_000, 2]] }], from: 0, to: 60_000 }
    const frame = renderBrailleChart(data, { columns: 60, rows: 6 })
    check(frame)
    expect(frame.lines[0]).toStartWith('━ p?ge ? 2 req/s x 10')
  })

  test('sizes: one row, two rows, clamps', () => {
    const one = renderBrailleChart(requestsChart(), { columns: 30, rows: 1 })
    check(one)
    expect(one.layout.legendRow).toBeUndefined()
    expect(one.layout.axisRow).toBeUndefined()
    const two = renderBrailleChart(requestsChart(), { columns: 30, rows: 2 })
    check(two)
    expect(two.layout).toMatchObject({ plotTop: 0, plotRows: 1, axisRow: 1 })
    const huge = renderBrailleChart(requestsChart(), { columns: 9999, rows: 9999 })
    expect([huge.columns, huge.rows]).toEqual([512, 256])
    check(huge)
    const zero = renderBrailleChart(requestsChart(), { columns: 0, rows: Number.NaN })
    expect([zero.columns, zero.rows]).toEqual([1, 1])
    check(zero)
  })

  test('empty and broken data draw a message frame of the same size, never throw', () => {
    const empty = renderBrailleChart({ title: 't', series: [], from: 0, to: 1 }, { columns: 40, rows: 5 })
    check(empty)
    expect(empty.lines[2]!.trim()).toBe('No data in this range.')
    const nulls = renderBrailleChart({ title: 't', series: [{ name: 'a', points: [[0, null]] }], from: 0, to: 1 }, { columns: 40, rows: 5 })
    expect(nulls.lines.join('')).toContain('No data')
    const broken = renderBrailleChart({ title: 't', series: [{ name: 'a', points: 'x' }] } as unknown as ChartData, { columns: 40, rows: 5 })
    check(broken)
    const worse = renderBrailleChart(null as unknown as ChartData, { columns: 40, rows: 5 })
    check(worse)
  })

  test('a single series spans the plot; flat and single-point series draw', () => {
    const total = renderBrailleChart(cpuTotalChart(), { columns: 60, rows: 8 })
    check(total)
    const flat = renderBrailleChart({ title: 't', series: [{ name: 'a', points: [[0, 5], [1000, 5]] }], from: 0, to: 1000 }, { columns: 30, rows: 6 })
    const flatChecked = check(flat)
    expect(flatChecked.cp.some(c => c > 0x2800 && c <= 0x28ff)).toBe(true)
    const point = renderBrailleChart({ title: 't', series: [{ name: 'a', points: [[500, 5]] }], from: 0, to: 1000 }, { columns: 30, rows: 6 })
    expect(check(point).cp.filter(c => c > 0x2800 && c <= 0x28ff).length).toBe(1)
  })

  test('messages wrap and center', () => {
    const frame = renderBrailleMessage('The file has no numeric column. Pass columns to pick one.', { columns: 24, rows: 6 })
    check(frame)
    expect(frame.lines.map(l => l.trim()).filter(l => l !== '')).toEqual(['The file has no numeric', 'column. Pass columns to', 'pick one.'])
  })

  test('a big chart stays fast', () => {
    const started = performance.now()
    check(renderBrailleChart(bigChart(12, 2000), { columns: 160, rows: 24 }))
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('number x axis', () => {
  test('a plain numeric x gets round-number labels, not clock times', () => {
    const data: ChartData = { title: 'loss', x: 'number', from: 1, to: 100, series: [{ name: 'loss', points: Array.from({ length: 100 }, (_, i) => [i + 1, 100 / (i + 1)] as const) }] }
    const frame = renderBrailleChart(data, { columns: 80, rows: 10 })
    const axis = frame.lines[frame.layout.axisRow!]!
    expect(axis).toMatch(/\b20\b.*\b40\b.*\b60\b.*\b80\b/)
    expect(axis).not.toMatch(/:/)
  })
})
