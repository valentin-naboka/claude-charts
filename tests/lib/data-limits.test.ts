// Inputs built to cost seconds, minutes or gigabytes before the caps: each is
// refused (or charted) within a time bound, with an error that names the limit.
import { describe, expect, test } from 'bun:test'
import { MAX_CELLS, MAX_COLUMNS, MAX_JSON_CONTAINERS, MAX_ROWS, MAX_TABLES, MAX_TABLE_SERIES, deriveTable, parseMarkdownTables, parseTableText, stampTime, tableToChart } from '../../lib/data'
import { compileExpr } from '../../lib/expr'
import type { ChartData } from '../../lib/types'

/** Generous for a slow machine; the inputs below took seconds to minutes before the caps. */
const BOUND_MS = 1500
const MiB4 = 4 * 1024 * 1024

/** `text` read as a file is: parsed, then charted when it is a table. */
function chart(text: string, opts: { split?: string[]; columns?: string[]; x?: string } = {}): ChartData | { series: unknown } {
  const parsed = parseTableText(text)
  return 'table' in parsed ? tableToChart(parsed.table, { title: 't', ...opts }) : parsed
}

/** The error `fn` throws and how long it took; fails when it returns. */
function refusal(fn: () => unknown): { kind: string; message: string; ms: number } {
  const start = performance.now()
  try {
    fn()
  } catch (e) {
    const err = e as { kind: string; message: string }
    return { kind: err.kind, message: err.message, ms: performance.now() - start }
  }
  throw new Error('expected a refusal')
}

function timed<T>(fn: () => T): { value: T; ms: number } {
  const start = performance.now()
  const value = fn()
  return { value, ms: performance.now() - start }
}

/** `piece` repeated up to `bytes` characters. */
const fillTo = (head: string, piece: string, tail: string, bytes = MiB4) => head + piece.repeat(Math.floor((bytes - head.length - tail.length) / piece.length)) + tail

describe('CSV and TSV', () => {
  test('a header wider than the column cap is refused before a row is read', () => {
    const header = Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => `c${i}`).join(',')
    const r = refusal(() => chart(`${header}\n${'1,'.repeat(MAX_COLUMNS)}1\n`))
    expect(r.kind).toBe('too-large')
    expect(r.message).toContain(`the limit is ${MAX_COLUMNS}`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('rows past the row cap are refused', () => {
    const r = refusal(() => chart(`a\n${'1\n'.repeat(MAX_ROWS + 1)}`))
    expect(r.kind).toBe('too-large')
    expect(r.message).toContain(`the limit is ${MAX_ROWS}`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('the cell budget counts a short row at its header width, and is checked as the rows are read', () => {
    // 200 columns over 4 MiB of one-field rows: 2 million rows of nothing to chart.
    const header = Array.from({ length: MAX_COLUMNS }, (_, i) => `c${i}`).join(',')
    const r = refusal(() => chart(fillTo(`${header}\n`, '1\n', '')))
    expect(r.kind).toBe('too-large')
    expect(r.message).toContain(`more than ${MAX_CELLS / MAX_COLUMNS} rows of ${MAX_COLUMNS} columns`)
    expect(r.message).toContain(`the limit is ${MAX_CELLS} cells`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('a table at the cell budget is charted', () => {
    const rows = MAX_CELLS / 5
    const lines = ['a,b,c,d,e']
    for (let i = 0; i < rows; i++) lines.push(`${i},${i % 7},${i % 11},${(i * 0.5).toFixed(1)},${i % 3}`)
    const { value, ms } = timed(() => chart(lines.join('\n')) as ChartData)
    expect(value.series.map(s => s.points.length)).toEqual([rows, rows, rows, rows, rows])
    expect(ms).toBeLessThan(5 * BOUND_MS)
    const r = refusal(() => chart(`${lines.join('\n')}\n1,2,3,4,5`))
    expect(r.message).toContain(`the limit is ${MAX_CELLS} cells`)
  })

  test('a line of 4 million delimiters builds no field past the header width', () => {
    const { value, ms } = timed(() => chart(fillTo('a,b\n1,', ',', '\n')) as ChartData)
    expect(value.series.map(s => s.name)).toEqual(['a'])
    expect(ms).toBeLessThan(BOUND_MS)
  })

  test('labels that split into more series than the cap are refused, named by column', () => {
    const lines = ['host,value']
    for (let i = 0; i < 200_000; i++) lines.push(`h${i},${i % 10}`)
    const r = refusal(() => chart(lines.join('\n')))
    expect(r.kind).toBe('too-large')
    expect(r.message).toContain(`splitting by host gives more than ${MAX_TABLE_SERIES} series`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('long labels times several value columns hit the series cap, not the memory', () => {
    const label = 'x'.repeat(90)
    const lines = ['host,a,b,c']
    for (let i = 0; i < 100_000; i++) lines.push(`${label}${i % 400},${i},${i},${i}`)
    const r = refusal(() => chart(lines.join('\n')))
    expect(r.message).toContain(`more than ${MAX_TABLE_SERIES} series`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('a blank line of many delimiters before the header is skipped, as before', () => {
    const data = chart(`${','.repeat(MAX_COLUMNS * 2)}\ntime,v\n2026-12-02T10:00:00Z,1\n2026-12-02T10:01:00Z,2\n`) as ChartData
    expect(data.series.map(s => s.name)).toEqual(['v'])
    expect(refusal(() => chart(`${','.repeat(MAX_COLUMNS)}a\n1\n`)).message).toContain(`more than ${MAX_COLUMNS} columns`)
  })

  test('a column named __proto__ is a column like any other', () => {
    const data = chart('time,__proto__\n2026-12-02T10:00:00Z,1\n2026-12-02T10:01:00Z,2\n') as ChartData
    expect(data.series.map(s => s.name)).toEqual(['__proto__'])
    expect(data.series[0]!.points.map(p => p[1])).toEqual([1, 2])
    const split = chart('__proto__,v\na,1\nb,2\n') as ChartData
    expect(split.series.map(s => s.name)).toEqual(['a', 'b'])
    // A JSON object of numbers keeps the key too, as a field rather than a prototype.
    const one = chart('{"__proto__":"5","b":2}') as ChartData
    expect(one.series.map(s => s.name)).toEqual(['__proto__', 'b'])
  })
})

describe('JSON, every shape', () => {
  test('more arrays and objects than the container cap are refused before parsing', () => {
    for (const text of [fillTo('[["a","b"]', ',[]', ']'), fillTo('{"columns":["a"],"rows":[{}', ',{}', ']}'), fillTo('[', '[],', '[]]')]) {
      const r = refusal(() => chart(text))
      expect(r.kind).toBe('too-large')
      expect(r.message).toContain(`the limit is ${MAX_JSON_CONTAINERS}`)
      expect(r.ms).toBeLessThan(BOUND_MS)
    }
  })

  test('array rows past the row cap are refused before rows are built', () => {
    const r = refusal(() => chart(`[["a","b"]${',[1,2]'.repeat(MAX_ROWS + 1)}]`))
    expect(r.message).toContain(`has ${MAX_ROWS + 1} rows; the limit is ${MAX_ROWS}`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('a wide first array names too many positional columns', () => {
    const wide = `[${Array(MAX_COLUMNS + 1).fill(1).join(',')}]`
    const r = refusal(() => chart(`[${wide}${',[]'.repeat(1000)}]`))
    expect(r.message).toContain(`the limit is ${MAX_COLUMNS} columns`)
  })

  test('a header row or a columns list wider than the cap is refused', () => {
    const names = Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => `"c${i}"`).join(',')
    expect(refusal(() => chart(`[[${names}],[1]]`)).message).toContain(`the limit is ${MAX_COLUMNS}`)
    expect(refusal(() => chart(`{"columns":[${names}],"rows":[[1]]}`)).message).toContain(`names ${MAX_COLUMNS + 1} columns; the limit is ${MAX_COLUMNS}`)
    expect(refusal(() => chart(`{"columns":[${names}],"rows":[{"c0":1}]}`)).message).toContain(`names ${MAX_COLUMNS + 1} columns`)
  })

  test('one wide row object, or an object of many numbers, is refused in linear time', () => {
    const keys = (n: number) => Array.from({ length: n }, (_, i) => `"k${i}":${i}`).join(',')
    for (const text of [`[{${keys(300_000)}}]`, `{"rows":[{${keys(300_000)}},{}]}`, `{${keys(300_000)}}`]) {
      const r = refusal(() => chart(text))
      expect(r.kind).toBe('too-large')
      expect(r.message).toContain(`${MAX_COLUMNS}`)
      expect(r.ms).toBeLessThan(BOUND_MS)
    }
  })

  test('column arrays past the cell budget are refused before rows are built', () => {
    const col = `[${Array(170_000).fill(1).join(',')}]`
    const r = refusal(() => chart(`{"a":${col},"b":${col},"c":${col}}`))
    expect(r.message).toContain(`has 170000 rows of 3 columns; the limit is ${MAX_CELLS} cells`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test("an object of objects holding 'key', 'key 2', ... is refused in linear time", () => {
    const inner = ['"key":1', ...Array.from({ length: 30_000 }, (_, i) => `"key ${i + 2}":1`)].join(',')
    const r = refusal(() => chart(`{"a":{${inner}},"b":{"v":1}}`))
    expect(r.message).toContain(`the limit is ${MAX_COLUMNS} columns`)
    expect(r.ms).toBeLessThan(BOUND_MS)
    // Under the cap the row-name column still steps past every taken name.
    const fields = ['key', 'key 2', 'key 3'].map(k => `"${k}":1`).join(',')
    const data = parseTableText(`{"a":{${fields}},"b":{${fields}}}`)
    expect('table' in data && data.table.columns[0]).toBe('key 4')
  })

  test('an object of objects with more rows than the cap is refused', () => {
    const r = refusal(() => chart(`{${Array.from({ length: MAX_ROWS + 1 }, (_, i) => `"k${i}":{}`).join(',')}}`))
    expect(r.message).toContain(`the limit is ${MAX_ROWS} rows`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })
})

describe('markdown tables', () => {
  test('more tables than the cap are refused', () => {
    const r = refusal(() => chart(fillTo('', 'a|b\n---|---\n1|2\n\n', '')))
    expect(r.message).toBe(`the text holds more than ${MAX_TABLES} tables; the limit is ${MAX_TABLES}.`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('a line of 4 million pipes with no separator row is no table, and is not split', () => {
    const { value, ms } = timed(() => parseMarkdownTables(fillTo('x|', '|', '\n1,2\n')))
    expect(value).toEqual([])
    expect(ms).toBeLessThan(BOUND_MS)
  })

  test('a table wider than the column cap, or longer than the row cap, is refused', () => {
    const w = MAX_COLUMNS + 1
    expect(refusal(() => parseMarkdownTables(`${'|a'.repeat(w)}|\n${'|---'.repeat(w)}|\n`)).message).toContain(`more than ${MAX_COLUMNS} columns`)
    const r = refusal(() => parseMarkdownTables(`a|b\n---|---\n${'1|2\n'.repeat(MAX_ROWS + 1)}`))
    expect(r.message).toContain(`more than ${MAX_ROWS} rows`)
    expect(r.ms).toBeLessThan(BOUND_MS)
  })

  test('repeated header names are numbered past every taken name, in linear time', () => {
    const tables = parseMarkdownTables(`| a | a 2 | a | a |\n|---|---|---|---|\n| 1 | 2 | 3 | 4 |`)
    expect(tables[0]!.columns).toEqual(['a', 'a 2', 'a 3', 'a 4'])
    const header = `|${' a |'.repeat(MAX_COLUMNS)}`
    const { value } = timed(() => parseMarkdownTables(`${header}\n|${'---|'.repeat(MAX_COLUMNS)}\n|${' 1 |'.repeat(MAX_COLUMNS)}`))
    expect(value[0]!.columns.at(-1)).toBe(`a ${MAX_COLUMNS}`)
    expect(new Set(value[0]!.columns).size).toBe(MAX_COLUMNS)
  })
})

describe('live helpers', () => {
  test("stampTime finds a free name past 'time', 'time 2', ... in linear time", () => {
    const columns = ['time', ...Array.from({ length: 30_000 }, (_, i) => `time ${i + 2}`)]
    const rows = [Object.fromEntries(columns.map(c => [c, 'text']))]
    const { value, ms } = timed(() => stampTime({ columns, rows }, 1_764_547_200_000))
    expect(value.x).toBe('time 30002')
    expect(ms).toBeLessThan(BOUND_MS)
  })

  test('deriveTable refuses a derived table past the cell budget before it computes a row', () => {
    const rows = Array.from({ length: 100_000 }, (_, i) => ({ time: 1_764_547_200 + i, a: i % 7 }))
    let evaluated = 0
    const expr = { ...compileExpr('a + 1') }
    const counted = { ...expr, evaluate: (get: (c: string) => number | null | undefined) => (evaluated++, expr.evaluate(get)) }
    const derived = Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, expr: counted }))
    const r = refusal(() => deriveTable({ columns: ['time', 'a'], rows }, derived, { strict: true }))
    expect(r.message).toBe(`the derived table has 100000 rows of 9 columns; the limit is ${MAX_CELLS} cells (rows times columns). Aggregate the rows (a coarser time bucket), or write only the columns to chart.`)
    expect(evaluated).toBe(0)
    expect(deriveTable({ columns: ['time', 'a'], rows }, derived.slice(0, 4), { strict: true }).table.columns).toHaveLength(5)
  })

  test('deriveTable and tableToChart refuse a table past the caps they are handed', () => {
    const columns = Array.from({ length: MAX_COLUMNS + 1 }, (_, i) => `c${i}`)
    const table = { columns, rows: [Object.fromEntries(columns.map(c => [c, 1]))] }
    expect(refusal(() => tableToChart(table, { title: 't' })).message).toContain(`the limit is ${MAX_COLUMNS}`)
    expect(refusal(() => deriveTable(table, [{ name: 's', expr: compileExpr('c0 + 1') }], { strict: true })).message).toContain(`the limit is ${MAX_COLUMNS}`)
  })
})
