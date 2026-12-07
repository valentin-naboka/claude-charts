import { describe, expect, test } from 'bun:test'
import { describeChart, seriesStats, summarize } from '../../lib/summary'
import type { ChartData } from '../../lib/types'
import { bigChart, cpuChart, requestsChart } from './charts'

describe('summary', () => {
  test('seriesStats', () => {
    const s = seriesStats({ name: 'a', points: [[1, 3], [2, null], [3, 1], [4, NaN], [5, 8]] })
    expect(s).toEqual({ name: 'a', count: 3, min: 1, max: 8, avg: 4, last: 8, minAt: 3, maxAt: 5, lastAt: 5 })
    expect(seriesStats({ name: 'a', points: [[1, 3], [5, 8]] }, 0, 2)).toMatchObject({ count: 1, last: 3 })
    expect(seriesStats({ name: 'a', points: [[1, null]] })).toBeUndefined()
  })

  test('summarize the cpu fixture', () => {
    expect(summarize(cpuChart(), { offsetMin: 60 })).toBe(
      [
        'CPU (%), 10:02-10:16 local (UTC+01:00), 9 points per series.',
        'iowait: min 0.24%, avg 0.359%, max 0.59% at 10:16, last 0.59%',
        'softirq: min 1.04%, avg 1.36%, max 1.74% at 10:15, last 1.04%',
        'system: min 7.26%, avg 8.64%, max 9.42% at 10:15, last 8.09%',
        'user: min 22.4%, avg 26.1%, max 29.8% at 10:16, last 29.8%',
      ].join('\n'),
    )
  })

  test('summarize the requests fixture', () => {
    const text = summarize(requestsChart(), { offsetMin: 0 })
    expect(text).toStartWith('Requests per minute, 09:00-09:30 local (UTC+00:00), 28 points per series.')
    expect(text).toContain('requests: min 836, avg 1,000, max 1,171 at 09:06, last 1,073')
    expect(text).toContain('errors: min 9, avg 24.6')
  })

  test('12 long names stay under 1500 characters and say what was left out', () => {
    const data = bigChart(12, 200, 100)
    const text = summarize({ ...data, truncated: true, note: 'Only the first 1000 rows came back, so later times are missing.' })
    expect(text.length).toBeLessThanOrEqual(1500)
    expect(text).toContain('Truncated')
    expect(text).toMatch(/\+\d+ more series not listed\.$/)
    expect(summarize(data, { maxChars: 300 }).length).toBeLessThanOrEqual(300)
  })

  test('no data, and broken data, still give a line', () => {
    expect(summarize({ title: 'x', series: [], from: 0, to: 0 })).toBe('x: no data.')
    expect(summarize(null as unknown as ChartData)).toBe('Chart: no data.')
    const gaps = summarize({ title: 'x', series: [{ name: 'a', points: [[0, null], [1000, null]] }], from: 0, to: 1000 }, { offsetMin: 0 })
    expect(gaps).toContain('a: no values')
  })

  test('describeChart is one short line', () => {
    const line = describeChart(requestsChart())
    expect(line).toBe('Requests per minute: requests 1,073 (836 to 1,171), errors 15 (9 to 37)')
    expect(describeChart(bigChart(12, 50, 100)).length).toBeLessThanOrEqual(240)
    expect(line).not.toContain('\n')
  })
})

describe('describeChart text', () => {
  test('control characters in titles and series names never reach the alt text', () => {
    const c = (code: number) => String.fromCharCode(code)
    const data: ChartData = { title: `cpu${c(7)}`, series: [{ name: `a${c(0)}b${c(0x2029)}`, points: [[1, 2], [2, 3]] }], from: 1, to: 2 }
    const text = describeChart(data)
    expect([...text].every(ch => ch.charCodeAt(0) >= 32 && ch.charCodeAt(0) !== 0x2029)).toBe(true)
    expect(text).toStartWith('cpu: ab')
  })
})

describe('number x axis and series units', () => {
  test('the header gives the x range and max reads at x=', () => {
    const data: ChartData = { title: 'Loss', x: 'number', from: 1, to: 4, series: [{ name: 'loss', points: [[1, 0.9], [2, 0.5], [3, 0.95], [4, 0.2]] }] }
    const text = summarize(data)
    expect(text.split('\n')[0]).toBe('Loss, x 1 to 4, 4 points per series.')
    expect(text).toContain('loss: min 0.2, avg 0.637, max 0.95 at x=3, last 0.2')
  })

  test('one point per series, as an appending live chart has at its first poll, is said in the singular', () => {
    const t = Date.UTC(2026, 11, 6, 21, 10, 50)
    const data: ChartData = { title: 'BTC', from: t, to: t, series: [{ name: 'price', points: [[t, 46_600]] }] }
    expect(summarize(data).split('\n')[0]).toEndWith(', 1 point per series.')
  })

  test('a series unit wins over the chart unit, and is named when the header does not carry it', () => {
    const data: ChartData = {
      title: 'Mix',
      unit: 'ms',
      x: 'number',
      from: 1,
      to: 2,
      series: [
        { name: 'lat', points: [[1, 5], [2, 7]] },
        { name: 'err', unit: '%', points: [[1, 1], [2, 2]] },
        { name: 'rps', unit: 'req/s', points: [[1, 900], [2, 1200]] },
      ],
    }
    const text = summarize(data)
    expect(text).toContain('lat: min 5, avg 6')
    expect(text).toContain('err: min 1%')
    expect(text).toContain('rps (req/s): min 900')
    expect(describeChart(data)).toContain('err 2% (1% to 2%)')
    expect(describeChart(data)).toContain('rps (req/s) 1,200')
  })
})
