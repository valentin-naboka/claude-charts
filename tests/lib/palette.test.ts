import { describe, expect, test } from 'bun:test'
import { hex, MAX_SERIES, parseHex, rgbOf, SERIES_COLORS, seriesColor, seriesHex, slotOf, TERMINAL_DEFAULT } from '../../lib/palette'

// WCAG 2 contrast, as the dataviz validator computes it.
const lum = (c: number) => {
  const lin = (v: number) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4)
  const [r, g, b] = rgbOf(c).map(lin) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const contrast = (a: number, b: number) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

describe('palette', () => {
  test('eight distinct series colors', () => {
    expect(SERIES_COLORS.length).toBe(MAX_SERIES)
    expect(new Set(SERIES_COLORS).size).toBe(8)
    for (const c of SERIES_COLORS) expect(c).toBeLessThanOrEqual(0xffffff)
  })

  test('slots 1-6 clear 3:1 on white, the iTerm2 navy and black; all 8 clear 2.7:1', () => {
    for (const [i, c] of SERIES_COLORS.entries()) {
      for (const bg of [0xffffff, 0x171e29, 0x000000]) {
        expect(contrast(c, bg)).toBeGreaterThanOrEqual(i < 6 ? 3 : 2.7)
      }
    }
  })

  test('helpers', () => {
    expect(hex(0x257de0)).toBe('#257de0')
    expect(hex(0x008a17)).toBe('#008a17')
    expect(seriesHex(9)).toBe(hex(SERIES_COLORS[1]!))
    expect(seriesColor(-1)).toBe(SERIES_COLORS[7]!)
    expect(parseHex('#abc')).toBe(0xaabbcc)
    expect(parseHex('257DE0')).toBe(0x257de0)
    expect(parseHex('nope')).toBeUndefined()
    expect(rgbOf(0x102030)).toEqual([0x10, 0x20, 0x30])
    expect(slotOf({}, 3)).toBe(3)
    expect(slotOf({ slot: 5 }, 0)).toBe(5)
    expect(TERMINAL_DEFAULT).toBe(0x01000000)
  })
})
