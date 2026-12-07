import { describe, expect, test } from 'bun:test'
import { chartWindow, clipPoints, downsampleMinMax, lastValue, pickSeries, resample, seriesMean, topSeries } from '../../lib/downsample'
import type { ChartData, Point } from '../../lib/types'

describe('downsample', () => {
  test('min-max keeps spikes and gaps, in time order', () => {
    const points: Point[] = Array.from({ length: 1000 }, (_, i): Point => [i, i === 500 ? 1000 : i === 700 ? -50 : i === 300 ? null : 1])
    const out = downsampleMinMax(points, 100)
    expect(out.length).toBeLessThanOrEqual(150)
    expect(out.some(p => p[1] === 1000)).toBe(true)
    expect(out.some(p => p[1] === -50)).toBe(true)
    expect(out.some(p => p[1] === null)).toBe(true)
    expect(out.map(p => p[0])).toEqual([...out.map(p => p[0])].sort((a, b) => a - b))
    expect(downsampleMinMax(points.slice(0, 10), 100)).toEqual(points.slice(0, 10))
  })

  test('resample averages buckets', () => {
    expect(resample([1, 3, 5, 7], 2)).toEqual([2, 6])
    expect(resample([1, null, null, null], 2)).toEqual([1, null])
    expect(resample([1, Number.NaN], 5)).toEqual([1, null])
  })

  test('topSeries keeps the largest by mean, in order, with pinned slots', () => {
    const series = [5, 1, 9, 3, 7].map((v, i) => ({ name: `s${i}`, points: [[0, v]] as Point[] }))
    const data: ChartData = { title: 't', series, from: 0, to: 1 }
    const top = topSeries(data, 3)
    expect(top.hidden).toBe(2)
    expect(top.data.series.map(s => [s.name, s.slot])).toEqual([
      ['s0', 0],
      ['s2', 2],
      ['s4', 4],
    ])
    // Filtering again never repaints the survivors.
    expect(topSeries(top.data, 2).data.series.map(s => [s.name, s.slot])).toEqual([
      ['s2', 2],
      ['s4', 4],
    ])
    expect(seriesMean({ name: 'x', points: [[0, null]] })).toBe(-Infinity)
  })

  test('pickSeries only reorders when over the limit', () => {
    const series = [1, 2, 3].map(v => ({ name: `s${v}`, points: [[0, v]] as Point[] }))
    expect(pickSeries(series, 3)).toEqual({ drawn: series, hidden: 0 })
    expect(pickSeries(series, 1).drawn.map(s => s.name)).toEqual(['s3'])
  })

  test('chartWindow, clipPoints, lastValue', () => {
    const points: Point[] = [[30, 3], [10, 1], [20, Number.NaN], [40, null]]
    expect(chartWindow({ from: 0, to: 100 }, [])).toEqual({ from: 0, to: 100 })
    expect(chartWindow({ from: 0, to: 0 }, [{ name: 'a', points }])).toEqual({ from: 10, to: 40 })
    expect(chartWindow({ from: 0, to: 0 }, [{ name: 'a', points: [[50, 1]] }])).toEqual({ from: 50 - 30_000, to: 50 + 30_000 })
    expect(chartWindow({ from: 0, to: 0 }, [])).toBeUndefined()
    expect(clipPoints(points, 15, 40)).toEqual([[20, null], [30, 3], [40, null]])
    expect(lastValue(clipPoints(points, 0, 100))).toBe(3)
    expect(lastValue([])).toBeUndefined()
  })
})
