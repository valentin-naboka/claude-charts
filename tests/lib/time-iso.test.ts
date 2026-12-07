import { describe, expect, test } from 'bun:test'
import { DAY, parseTime } from '../../lib/time'

/** Epoch ms of a UTC date in any year, 0 to 99 included (Date.UTC would read those as 1900 to 1999). */
function utc(y: number, mo: number, d: number, h = 0, mi = 0, s = 0): number {
  const date = new Date(0)
  date.setUTCFullYear(y, mo - 1, d)
  return date.setUTCHours(h, mi, s, 0)
}

describe('parseTime never shifts a date it cannot hold', () => {
  test('years 0000 to 0099 keep their century', () => {
    expect(parseTime('0050-06-01T00:00:00Z')).toBe(utc(50, 6, 1))
    expect(new Date(parseTime('0050-06-01T00:00:00Z')!).toISOString()).toBe('0050-06-01T00:00:00.000Z')
    expect(new Date(parseTime('0000-01-01')!).toISOString()).toBe('0000-01-01T00:00:00.000Z')
    expect(new Date(parseTime('0099-12-31 23:59:59')!).toISOString()).toBe('0099-12-31T23:59:59.000Z')
    expect(new Date(parseTime('0007-03-04T05:06:07.5+01:00')!).toISOString()).toBe('0007-03-04T04:06:07.500Z')
    expect(parseTime('0100-01-01T00:00:00Z')).toBe(utc(100, 1, 1))
    expect(parseTime('1999-12-31T00:00:00Z')).toBe(Date.UTC(1999, 11, 31))
  })

  test('a day past its month end is refused, leap years counted', () => {
    for (const bad of ['2026-02-31', '2026-02-30', '2026-02-29', '2026-04-31', '2026-06-31', '2026-09-31', '2026-11-31', '1900-02-29', '2100-02-29', '0001-02-29', '2026-12-00', '2026-00-10']) {
      expect(parseTime(bad), bad).toBeUndefined()
    }
    expect(parseTime('2024-02-29')).toBe(Date.UTC(2024, 1, 29))
    expect(parseTime('2000-02-29')).toBe(Date.UTC(2000, 1, 29))
    expect(parseTime('0000-02-29')).toBe(utc(0, 2, 29))
    expect(parseTime('2026-01-31T12:00:00Z')).toBe(Date.UTC(2026, 0, 31, 12))
    expect(parseTime('2026-12-31')).toBe(Date.UTC(2026, 11, 31))
  })

  test('an hour past 23, a minute past 59 or a second 60 off a day end is refused', () => {
    for (const bad of ['2026-12-02T25:00:00Z', '2026-12-02T24:00:00Z', '2026-12-02T23:60:00Z', '2026-12-02T12:30:60Z', '2026-12-02T23:59:61Z']) {
      expect(parseTime(bad), bad).toBeUndefined()
    }
    // A leap second ends a UTC day, and reads as the first instant of the next.
    expect(parseTime('2016-12-31T23:59:60Z')).toBe(Date.UTC(2017, 0, 1))
    expect(parseTime('2017-01-01T05:29:60+05:30')).toBe(Date.UTC(2017, 0, 1))
    expect(parseTime('2016-12-31T23:59:60.250Z')).toBe(Date.UTC(2017, 0, 1) + 250)
  })

  test('offsets reach 14 hours at most, with a minute part under 60', () => {
    const t = Date.UTC(2026, 11, 2, 12)
    expect(parseTime('2026-12-03T02:00:00+14:00')).toBe(t)
    expect(parseTime('2026-12-02T00:00:00-12:00')).toBe(t)
    expect(parseTime('2026-12-01T22:00:00-1400')).toBe(t)
    expect(parseTime('2026-12-02T17:45:00+05:45')).toBe(t)
    for (const bad of ['2026-12-02T12:00:00+99:99', '2026-12-02T12:00:00+14:01', '2026-12-02T12:00:00-15:00', '2026-12-02T12:00:00+05:60', '2026-12-02T12:00:00+2400']) {
      expect(parseTime(bad), bad).toBeUndefined()
    }
  })

  test('the forms read before still read the same', () => {
    const T = Date.UTC(2026, 11, 2, 23, 2, 33)
    expect(parseTime('2026-12-02T23:02:33Z')).toBe(T)
    expect(parseTime('2026-12-02 23:02:33')).toBe(T)
    expect(parseTime('2026-12-03T00:02:33+01:00')).toBe(T)
    expect(parseTime('2026-12-02T23:02:33.9996Z')).toBe(T + 1000)
    expect(parseTime('2026-12-02')).toBe(T - (T % DAY))
  })
})
