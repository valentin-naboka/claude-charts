import { describe, expect, test } from 'bun:test'
import { bucketByX, SPARK_BLOCKS, sparkline, sparklineRows } from '../../lib/spark'
import type { ChartData } from '../../lib/types'
import { cpuChart, requestsChart } from './charts'

describe('sparkline', () => {
  test('eight levels low to high', () => {
    expect(SPARK_BLOCKS.join('')).toBe('▁▂▃▄▅▆▇█')
    expect(sparkline([0, 1, 2, 3, 4, 5, 6, 7], 8)).toBe('▁▂▃▄▅▆▇█')
  })

  test('nulls are spaces; flat lines sit low at zero, mid otherwise', () => {
    expect(sparkline([1, null, 3], 3)).toBe('▁ █')
    expect(sparkline([5, 5, 5], 3)).toBe('▄▄▄')
    expect(sparkline([0, 0], 2)).toBe('▁▁')
    expect(sparkline([null, null], 2)).toBe('  ')
    expect(sparkline([], 5)).toBe('')
  })

  test('long input is averaged into width cells; short input keeps its length', () => {
    const values = Array.from({ length: 300 }, (_, i) => i)
    const line = sparkline(values, 20)
    expect([...line].length).toBe(20)
    expect(line[0]).toBe('▁')
    expect(line[19]).toBe('█')
    expect([...sparkline([1, 2, 3], 20)].length).toBe(3)
    expect(sparkline([1, 2, 3], 0)).toBe('')
  })

  test('a fixed scale clamps', () => {
    expect(sparkline([0, 50, 100, 200], 4, { min: 0, max: 100 })).toBe('▁▅██')
    expect(sparkline([-10, 5], 2, { min: 0 })).toBe('▁█')
  })
})

describe('bucketByX', () => {
  test('points land in cells by x; empty cells between points take the nearer value', () => {
    expect(bucketByX([[0, 1], [10, 5]], 0, 10, 5)).toEqual([1, 1, 1, 5, 5])
    expect(bucketByX([[0, 1], [5, 3], [10, 5]], 0, 10, 11)).toEqual([1, 1, 1, 3, 3, 3, 3, 3, 5, 5, 5])
    expect(bucketByX([[0, 2], [1, 4], [9, 6]], 0, 10, 2)).toEqual([3, 6])
  })

  test('a null point is a gap halfway to its neighbors; cells outside the points stay null', () => {
    expect(bucketByX([[0, 1], [5, null], [10, 3]], 0, 10, 11)).toEqual([1, 1, 1, null, null, null, null, null, 3, 3, 3])
    expect(bucketByX([[0, 1], [4, null], [8, 3]], 0, 10, 5)).toEqual([1, 1, null, null, 3])
    expect(bucketByX([[4, 1], [6, 2]], 0, 10, 5)).toEqual([null, null, 1, 2, null])
    expect(bucketByX([], 0, 10, 3)).toEqual([null, null, null])
    expect(bucketByX([[1, 1]], 0, 10, 0)).toEqual([])
  })
})

describe('sparklineRows', () => {
  test('one row per series, aligned columns, values in the series unit', () => {
    const r = sparklineRows(cpuChart(), 100)
    expect(r.rows.map(x => x.name)).toEqual(['iowait', 'softirq', 'system', 'user'])
    expect(r.hidden).toBe(0)
    expect(r.nameWidth).toBe(7)
    for (const row of r.rows) {
      expect(row.spark).toHaveLength(r.sparkWidth)
      expect(row.spark).toMatch(/^[▁▂▃▄▅▆▇█ ]+$/)
    }
    expect(r.rows[3]!.last).toBe('29.8%')
    expect(r.rows[3]!.range).toMatch(/% to .*%$/)
    expect(7 + 1 + r.sparkWidth + 1 + r.lastWidth + 2 + r.rangeWidth).toBeLessThanOrEqual(100)
  })

  test('narrow: the range column goes first; more series than rows keeps the largest', () => {
    const narrow = sparklineRows(requestsChart(), 36)
    expect(narrow.rangeWidth).toBe(0)
    expect(narrow.rows.every(x => x.range === '')).toBe(true)
    const many: ChartData = { title: 't', x: 'number', from: 1, to: 3, series: Array.from({ length: 5 }, (_, i) => ({ name: `s${i}`, unit: 'ms', points: [[1, i], [2, i + 1], [3, i]] as const })) }
    const two = sparklineRows(many, 80, 2)
    expect(two.rows.map(x => x.name)).toEqual(['s3', 's4'])
    expect(two.hidden).toBe(3)
    expect(two.rows[0]!.last).toBe('3 ms')
    expect(two.rows[0]!.range).toBe('3 to 4 ms')
  })
})
