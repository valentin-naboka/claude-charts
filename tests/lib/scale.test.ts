import { describe, expect, test } from 'bun:test'
import { autoZero, formatTick, formatValue, groupThousands, isPercentUnit, niceStep, niceTicks, rowAxis, rowPosition, unitSuffix, valueExtent } from '../../lib/scale'
import { rng } from './helpers'

describe('scale', () => {
  test('niceStep and niceTicks', () => {
    expect([0.7, 1, 1.2, 2.2, 3, 6, 11, 2600].map(niceStep)).toEqual([1, 1, 2, 2.5, 5, 10, 20, 5000])
    expect(niceTicks(0.5, 18, 5)).toEqual({ min: 0, max: 20, step: 5, ticks: [0, 5, 10, 15, 20] })
    expect(niceTicks(61000, 64000, 4).ticks).toEqual([61000, 62000, 63000, 64000])
    expect(niceTicks(0.1, 0.3, 4).ticks).toEqual([0, 0.1, 0.2, 0.3])
    expect(niceTicks(0.1, 0.3, 3).ticks).toEqual([0, 0.2, 0.4])
    expect(niceTicks(0.1, 0.3, 4, false).ticks).toEqual([0.1, 0.2, 0.3])
  })

  test('autoZero', () => {
    expect(autoZero(0.24, 29.76)).toBe(true)
    expect(autoZero(9, 1171)).toBe(true)
    expect(autoZero(836, 1171)).toBe(false)
    expect(autoZero(-10, -2)).toBe(true)
  })

  test('rowAxis puts every tick on a whole row, evenly spaced, covering the data', () => {
    const r = rng(3)
    for (let k = 0; k < 400; k++) {
      const scale = 10 ** Math.floor(r() * 12 - 4)
      const a = (r() - 0.3) * scale
      const b = a + r() * scale
      const rows = 1 + Math.floor(r() * 40)
      const axis = rowAxis(a, b, rows)
      expect(axis.ticks.length).toBeGreaterThanOrEqual(1)
      expect(axis.used).toBeLessThanOrEqual(rows)
      expect(axis.top).toBe(rows - axis.used)
      expect(axis.min).toBeLessThanOrEqual(Math.min(a, b) + 1e-9 * scale)
      expect(axis.max).toBeGreaterThanOrEqual(Math.max(a, b) - 1e-9 * scale)
      for (const t of axis.ticks) {
        expect(Number.isInteger(t.row)).toBe(true)
        expect(t.row).toBeGreaterThanOrEqual(0)
        expect(t.row).toBeLessThan(rows)
        expect(Math.abs(rowPosition(axis, t.value) - t.row)).toBeLessThan(1e-6)
      }
      if (rows >= 2) {
        expect(axis.ticks[0]!.value).toBe(axis.max)
        expect(axis.ticks[axis.ticks.length - 1]!.row).toBe(rows - 1)
        const gaps = axis.ticks.slice(1).map((t, i) => t.row - axis.ticks[i]!.row)
        expect(new Set(gaps).size).toBeLessThanOrEqual(1)
      }
    }
  })

  test('rowAxis on the fixtures: cpu 0..30 and requests 0..1,500 every 3 rows; 0..20 every 2 below an unused row', () => {
    expect(rowAxis(0.24, 29.76, 10).ticks.map(t => [t.value, t.row])).toEqual([
      [30, 0],
      [20, 3],
      [10, 6],
      [0, 9],
    ])
    expect(rowAxis(9, 1171, 10).ticks.map(t => [t.value, t.row])).toEqual([
      [1500, 0],
      [1000, 3],
      [500, 6],
      [0, 9],
    ])
    const spare = rowAxis(0.5, 18, 10)
    expect(spare.top).toBe(1)
    expect(spare.ticks.map(t => [t.value, t.row])).toEqual([
      [20, 1],
      [15, 3],
      [10, 5],
      [5, 7],
      [0, 9],
    ])
    expect(rowAxis(5, 5, 6).min).toBe(0)
    expect(rowAxis(0, 0, 6).max).toBeGreaterThan(0)
  })

  test('valueExtent skips nulls, NaN and points outside the window', () => {
    const series = [{ name: 'a', points: [[1, 5], [2, null], [3, NaN], [4, -1], [9, 100]] as const }]
    expect(valueExtent(series)).toEqual({ lo: -1, hi: 100 })
    expect(valueExtent(series, 0, 5)).toEqual({ lo: -1, hi: 5 })
    expect(valueExtent([{ name: 'x', points: [[1, null]] }])).toBeUndefined()
  })

  test('formatTick: in full under 10,000, compact above, decimals from the step', () => {
    expect([0, 2500, 5000, 7500].map(v => formatTick(v, 2500, 7500))).toEqual(['0', '2,500', '5,000', '7,500'])
    expect([0, 500000, 1000000, 1500000].map(v => formatTick(v, 500000, 1500000))).toEqual(['0', '0.5M', '1.0M', '1.5M'])
    expect([10000, 20000].map(v => formatTick(v, 10000, 20000))).toEqual(['10K', '20K'])
    expect([0, 0.25, 0.5].map(v => formatTick(v, 0.25))).toEqual(['0', '0.25', '0.50'])
    expect(formatTick(-40, 20, 60)).toBe('-40')
    expect(formatTick(3e9, 1e9, 3e9)).toBe('3B')
  })

  test('formatValue: 3 significant digits, separators, compact, percent', () => {
    expect(formatValue(15.76)).toBe('15.8')
    expect(formatValue(0.03)).toBe('0.03')
    expect(formatValue(2.457)).toBe('2.46')
    expect(formatValue(1284.5)).toBe('1,285')
    expect(formatValue(12345)).toBe('12.3K')
    expect(formatValue(4561234)).toBe('4.56M')
    expect(formatValue(999999)).toBe('1M')
    expect(formatValue(-0.5)).toBe('-0.5')
    expect(formatValue(0)).toBe('0')
    expect(formatValue(15.76, 'percentage')).toBe('15.8%')
    expect(formatValue(NaN)).toBe('-')
    expect(groupThousands('-1234567.5')).toBe('-1,234,567.5')
    expect(unitSuffix('kilobits/s')).toBe('')
    expect(isPercentUnit('Percentage')).toBe(true)
  })
})

describe('scale extremes', () => {
  test('infinite, overflowing, tiny and huge-offset domains give a few finite ticks, fast', () => {
    const domains: [number, number][] = [[-1e308, 1e308], [-Infinity, Infinity], [0, Number.MAX_VALUE], [3e15, 3e15 + 1], [1e20, 1e20 + 1e6], [-5e-324, 5e-324], [1e-300, 2e-300], [9.007e15, 9.007e15 + 1e5]]
    const started = performance.now()
    for (const [lo, hi] of domains) {
      const t = niceTicks(lo, hi, 6)
      expect(t.ticks.length).toBeGreaterThanOrEqual(2)
      expect(t.ticks.length).toBeLessThanOrEqual(8)
      expect(t.ticks.every(Number.isFinite)).toBe(true)
      const axis = rowAxis(lo, hi, 12)
      expect(axis.ticks.length).toBeGreaterThanOrEqual(2)
      expect(axis.ticks.every(k => Number.isFinite(k.value) && Number.isFinite(k.row))).toBe(true)
    }
    expect(performance.now() - started).toBeLessThan(500)
  })

  test('past the T suffix and below 6 decimals, numbers keep their digits', () => {
    expect([formatValue(4.2e15), formatValue(1e308), formatValue(-7.5e18), formatValue(999e12), formatValue(3e-8)]).toEqual(['4.2e15', '1e308', '-7.5e18', '999T', '3e-8'])
    expect(formatTick(3e-8, 1e-8, 5e-8)).toBe('3e-8')
    expect(formatTick(2.5e-7, 5e-8)).toBe('2.5e-7')
    expect(formatTick(7.5e15, 2.5e15)).toBe('7.5e15')
    expect(formatTick(1.000012, 2e-6, 1.00002)).toBe('1.000012')
    expect(formatTick(1.0000125, 5e-7, 1.00002)).toBe('1.0000125')
    expect(formatTick(0.25, 0.05)).toBe('0.25')
  })
})
