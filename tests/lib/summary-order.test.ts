// summarize and seriesStats read points in place, in any order, and give what they gave over sorted copies.
import { describe, expect, test } from 'bun:test'
import { seriesStats, summarize } from '../../lib/summary'
import type { ChartData, Point } from '../../lib/types'

const shuffled = <T,>(items: readonly T[]): T[] => {
  const out = items.slice()
  let seed = 7
  for (let i = out.length - 1; i > 0; i--) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    const j = seed % (i + 1)
    ;[out[i], out[j]] = [out[j]!, out[i]!]
  }
  return out
}

describe('seriesStats in any order', () => {
  test('a min or max held more than once is placed at its earliest time; last is the latest time', () => {
    const sorted: Point[] = [[1, 5], [2, 9], [3, 1], [4, 9], [5, 1], [6, null], [7, 4]]
    const want = { count: 6, min: 1, minAt: 3, max: 9, maxAt: 2, last: 4, lastAt: 7 }
    expect(seriesStats({ name: 'a', points: sorted })).toMatchObject(want)
    expect(seriesStats({ name: 'a', points: sorted.slice().reverse() })).toMatchObject(want)
    expect(seriesStats({ name: 'a', points: shuffled(sorted) })).toMatchObject(want)
  })

  test('bounds, non-finite times and values, and malformed points are skipped', () => {
    const points = [[0, 100], [1, 2], [Number.NaN, 50], [2, Infinity], [3, 3], [99, -5], null, [4]] as unknown as Point[]
    expect(seriesStats({ name: 'a', points }, 1, 10)).toMatchObject({ count: 2, min: 2, max: 3, last: 3, lastAt: 3 })
  })
})

describe('summarize without copies', () => {
  test('the text is the same whatever order the points come in', () => {
    const t0 = Date.UTC(2026, 11, 2, 10)
    const points: Point[] = Array.from({ length: 500 }, (_, i) => [t0 + i * 60_000, i % 37 === 0 ? null : Math.round(Math.sin(i / 9) * 100)])
    const data = (pts: readonly Point[]): ChartData => ({ title: 'cpu', unit: 'ms', series: [{ name: 'p95', points: pts }, { name: 'p50', points: pts.map(([t, v]) => [t, v === null ? null : v / 2]) }], from: t0, to: t0 + 499 * 60_000 })
    const want = summarize(data(points), { offsetMin: 0 })
    expect(want).toContain('p95: min -100, avg 1.04, max 100 at 10:14, last -89')
    expect(summarize(data(shuffled(points)), { offsetMin: 0 })).toBe(want)
    expect(summarize(data(points.slice().reverse()), { offsetMin: 0 })).toBe(want)
  })

  test('a million points are summarized quickly', () => {
    const series = Array.from({ length: 5 }, (_, s) => ({ name: `s${s}`, points: Array.from({ length: 200_000 }, (_, i): Point => [i, (i * (s + 1)) % 1000]) }))
    const start = performance.now()
    const text = summarize({ title: 'big', x: 'number', series, from: 0, to: 199_999 })
    expect(performance.now() - start).toBeLessThan(1500)
    expect(text).toContain('200000 points per series')
    expect(text).toContain('s0: min 0, avg 500, max 999 at x=999, last 999')
  })
})
