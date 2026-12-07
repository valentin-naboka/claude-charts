import { describe, expect, test } from 'bun:test'
import {
  alignDown,
  clockLabel,
  DAY,
  dateTimeLabel,
  formatRange,
  HOUR,
  MINUTE,
  niceIntervalSec,
  parseRange,
  parseTime,
  rangeLabel,
  timeTicks,
  toRfc3339,
  utcOffsetLabel,
} from '../../lib/time'

const T = Date.UTC(2026, 11, 2, 23, 2, 33)

describe('time', () => {
  test('parseRange takes presets, any <n><unit> and now-<n><unit>', () => {
    expect(parseRange('15m')).toBe(15 * MINUTE)
    expect(parseRange('1h')).toBe(HOUR)
    expect(parseRange('6h')).toBe(6 * HOUR)
    expect(parseRange('24h')).toBe(DAY)
    expect(parseRange('7d')).toBe(7 * DAY)
    expect(parseRange('now-6h')).toBe(6 * HOUR)
    expect(parseRange(' now - 30m ')).toBe(30 * MINUTE)
    expect(parseRange('2w')).toBe(14 * DAY)
    for (const bad of ['', 'now', '6', 'h', '-6h', '1y', '30s', '40d', 'now-6h/d', '6h; drop']) expect(parseRange(bad)).toBeUndefined()
  })

  test('formatRange', () => {
    expect([15 * MINUTE, HOUR, 6 * HOUR, DAY, 7 * DAY, 90 * MINUTE, 45_000].map(formatRange)).toEqual(['15m', '1h', '6h', '24h', '7d', '90m', '45s'])
  })

  test('toRfc3339 drops milliseconds', () => {
    expect(toRfc3339(T + 789)).toBe('2026-12-02T23:02:33Z')
  })

  test('parseTime reads ISO, ClickHouse and epoch forms', () => {
    expect(parseTime('2026-12-02T23:02:33Z')).toBe(T)
    expect(parseTime('2026-12-02 23:02:33')).toBe(T)
    expect(parseTime('2026-12-02T23:02:33.250Z')).toBe(T + 250)
    expect(parseTime('2026-12-03T00:02:33+01:00')).toBe(T)
    expect(parseTime('2026-12-02T18:02:33-0500')).toBe(T)
    expect(parseTime(T / 1000)).toBe(T)
    expect(parseTime(T)).toBe(T)
    expect(parseTime(String(T / 1000))).toBe(T)
    for (const bad of ['', 'yesterday', '2026-13-02', 42, null, undefined, {}]) expect(parseTime(bad)).toBeUndefined()
  })

  test('niceIntervalSec picks the smallest nice bucket that fits', () => {
    expect(niceIntervalSec(30 * MINUTE, 30)).toBe(60)
    expect(niceIntervalSec(HOUR, 300)).toBe(15)
    expect(niceIntervalSec(6 * HOUR, 300)).toBe(120)
    expect(niceIntervalSec(7 * DAY, 300)).toBe(3600)
    expect(niceIntervalSec(10 * 365 * DAY, 10)).toBe(365 * 86400)
    expect(niceIntervalSec(1000, 0)).toBe(1)
  })

  test('alignDown', () => {
    expect(alignDown(T, MINUTE)).toBe(Date.UTC(2026, 11, 2, 23, 2, 0))
  })

  test('local labels shift by offsetMin', () => {
    expect(clockLabel(T, { offsetMin: 60 })).toBe('00:02')
    expect(clockLabel(T, { offsetMin: 0, seconds: true })).toBe('23:02:33')
    expect(clockLabel(T, { offsetMin: -330 })).toBe('17:32')
    expect(dateTimeLabel(T, 60)).toBe('Dec 3 00:02')
    expect(rangeLabel(T, T + HOUR, 0)).toBe('23:02-00:02')
    expect(rangeLabel(T, T + 2 * DAY, 0)).toBe('Dec 2 23:02 - Dec 4 23:02')
    expect(utcOffsetLabel(60)).toBe('UTC+01:00')
    expect(utcOffsetLabel(-330)).toBe('UTC-05:30')
  })

  test('timeTicks land on round local times within the window', () => {
    const from = Date.UTC(2026, 11, 2, 22, 50, 5)
    const ticks = timeTicks(from, from + 30 * MINUTE, 7, 60)
    expect(ticks.map(t => t.label)).toEqual(['23:55', '00:00', '00:05', '00:10', '00:15', '00:20'])
    for (const t of ticks) expect(t.t).toBeGreaterThanOrEqual(from)
    // A half-hour offset zone keeps local-round labels.
    expect(timeTicks(from, from + 30 * MINUTE, 7, 330)[0]!.label).toBe('04:25')
  })

  test('timeTicks add the date past a day and seconds below a minute', () => {
    const from = Date.UTC(2026, 11, 1, 0, 0)
    expect(timeTicks(from, from + 7 * DAY, 8, 0).map(t => t.label)).toEqual(['Dec 1', 'Dec 2', 'Dec 3', 'Dec 4', 'Dec 5', 'Dec 6', 'Dec 7', 'Dec 8'])
    expect(timeTicks(from + 6 * HOUR, from + 3 * DAY, 4, 0)[0]!.label).toBe('Dec 2')
    expect(timeTicks(from, from + 2 * MINUTE, 5, 0).map(t => t.label)).toEqual(['00:00:00', '00:00:30', '00:01:00', '00:01:30', '00:02:00'])
    expect(timeTicks(from, from, 5)).toEqual([])
    expect(timeTicks(from, from + HOUR, 3, 0).length).toBeLessThanOrEqual(3)
  })
})
