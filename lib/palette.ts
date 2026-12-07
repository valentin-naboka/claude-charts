// Colors for every renderer, as 0xRRGGBB numbers (a Raster cell's color) with
// hex helpers (a Text color). A terminal chart cannot know its background, so one
// set must read on both a dark and a light iTerm2 theme.
import type { Series } from './types'

// Checked with the dataviz skill's validate_palette.js against #ffffff, #171e29 (this iTerm2 profile) and #000000: adjacent CVD dE 8.3+ and normal dE 27.4+ in both modes, slots 1-3 pass all-pairs (13.0), slots 1-6 clear 3:1 on all three, violet (2.99 on navy) and yellow (2.76 on white) lean on the always-present legend.
export const SERIES_COLORS: readonly number[] = [
  0x257de0, // blue
  0xe24d8b, // magenta
  0x008a17, // green
  0xec4647, // red
  0x00a888, // aqua
  0xe76624, // orange
  0x6a4ce2, // violet
  0xd28e05, // yellow
]

/** The palette has 8 slots: a renderer draws at most 8 series and names the rest as hidden. */
export const MAX_SERIES = 8

/** A Raster color meaning "the terminal's own color" (foreground or background). */
export const TERMINAL_DEFAULT = 0x01000000

/** Text inside a Raster: the terminal's own foreground, readable on any theme. */
export const INK = TERMINAL_DEFAULT

/** Axis rules, tick marks and gridlines: 3.95:1 on white, 4.24:1 on #171e29, 5.3:1 on black. */
export const AXIS = 0x808080

/** The color of palette slot `slot` (wraps past 8; renderers never ask for more than 8). */
export function seriesColor(slot: number): number {
  const i = Number.isFinite(slot) ? ((Math.trunc(slot) % MAX_SERIES) + MAX_SERIES) % MAX_SERIES : 0
  return SERIES_COLORS[i]!
}

/** The palette slot a series draws with: its pinned `slot`, else its position. */
export function slotOf(series: Pick<Series, 'slot'>, index: number): number {
  return series.slot ?? index
}

/** `#rrggbb` for a 0xRRGGBB color. */
export function hex(color: number): string {
  return '#' + (color & 0xffffff).toString(16).padStart(6, '0')
}

/** `#rrggbb` of palette slot `slot`. */
export function seriesHex(slot: number): string {
  return hex(seriesColor(slot))
}

/** `#rgb` or `#rrggbb` to 0xRRGGBB; undefined for anything else. */
export function parseHex(text: string): number | undefined {
  const m = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim())
  if (!m) return undefined
  const h = m[1]!
  const full = h.length === 3 ? h[0]! + h[0]! + h[1]! + h[1]! + h[2]! + h[2]! : h
  return parseInt(full, 16)
}

/** [r, g, b] bytes of a 0xRRGGBB color. */
export function rgbOf(color: number): [number, number, number] {
  return [(color >>> 16) & 255, (color >>> 8) & 255, color & 255]
}
