#!/usr/bin/env bun
// Renders the fixture charts with the lib into tests/out/, for eyeballing
// without a session:
//   braille-<name>-<cols>x<rows>.txt    the Raster as plain lines
//   braille-<name>-<cols>x<rows>.ansi   the same in its colors: cat it in a terminal
//   spark-<name>-<cols>.txt / .ansi     the sparkline rows the plugin draws
//   summary-<name>.txt                  what the model reads
// Run from the repo root: bun scripts/preview.ts
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { renderBrailleChart } from '../lib/braille'
import type { BrailleFrame } from '../lib/braille'
import { decodeU32LE } from '../lib/base64'
import { parseTableText, tableToChart } from '../lib/data'
import { rgbOf, seriesHex, TERMINAL_DEFAULT } from '../lib/palette'
import { sparklineRows } from '../lib/spark'
import { summarize } from '../lib/summary'
import type { ChartData } from '../lib/types'

const ROOT = new URL('..', import.meta.url).pathname
const OUT = `${ROOT}tests/out/`
const FIXTURES = `${ROOT}tests/fixtures/`

function load(file: string, title: string, unit?: string): ChartData {
  const parsed = parseTableText(readFileSync(FIXTURES + file, 'utf8'))
  if (!('table' in parsed)) throw new Error(`${file} is not a table`)
  return tableToChart(parsed.table, { title, ...(unit !== undefined ? { unit } : {}) })
}

const charts: Record<string, ChartData> = {
  requests: load('requests.json', 'Requests per minute'),
  cpu: load('cpu.csv', 'CPU', '%'),
}

mkdirSync(OUT, { recursive: true })
const written: string[] = []
const write = (name: string, text: string) => {
  writeFileSync(OUT + name, text)
  written.push(OUT + name)
}

const RESET = '\x1b[0m'
const fgCode = (rgb: number) => {
  if (rgb === TERMINAL_DEFAULT) return '\x1b[39m'
  const [r, g, b] = rgbOf(rgb)
  return `\x1b[38;2;${r};${g};${b}m`
}

/** The frame's cells in their foreground colors, one line per row. */
function ansiFrame(frame: BrailleFrame): string {
  const words = decodeU32LE(frame.cells)
  const lines: string[] = []
  for (let r = 0; r < frame.rows; r++) {
    let line = ''
    for (let c = 0; c < frame.columns; c++) {
      const i = (r * frame.columns + c) * 3
      line += fgCode(words[i + 1]!) + String.fromCodePoint(words[i]!)
    }
    lines.push(line + RESET)
  }
  return lines.join('\n') + '\n'
}

const hexCode = (hex: string) => fgCode(Number.parseInt(hex.slice(1), 16))

for (const [name, data] of Object.entries(charts)) {
  for (const [columns, rows] of [[100, 12], [60, 8], [40, 6]] as const) {
    const frame = renderBrailleChart(data, { columns, rows })
    write(`braille-${name}-${columns}x${rows}.txt`, frame.lines.join('\n') + '\n')
    write(`braille-${name}-${columns}x${rows}.ansi`, ansiFrame(frame))
  }
  for (const columns of [100, 50]) {
    const layout = sparklineRows(data, columns)
    const plain = layout.rows.map(r => `${r.name.padEnd(layout.nameWidth)} ${r.spark} ${r.last.padStart(layout.lastWidth)}${layout.rangeWidth > 0 ? `  ${r.range}` : ''}`)
    const ansi = layout.rows.map(
      r =>
        `\x1b[2m${r.name.padEnd(layout.nameWidth)}${RESET} ${hexCode(seriesHex(r.slot))}${r.spark}${RESET} ${r.last.padStart(layout.lastWidth)}` +
        (layout.rangeWidth > 0 ? `  \x1b[2m${r.range}${RESET}` : ''),
    )
    write(`spark-${name}-${columns}.txt`, plain.join('\n') + '\n')
    write(`spark-${name}-${columns}.ansi`, ansi.join('\n') + '\n')
  }
  write(`summary-${name}.txt`, summarize(data) + '\n')
}

console.log(written.join('\n'))
