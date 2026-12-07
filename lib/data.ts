// Any data into ChartData: inline series (plain values or [x, value] pairs)
// or a table (CSV, TSV or JSON) the model wrote to a file. Nothing here knows
// a data source. Everything comes from the model or a file, so every field is
// checked and capped, and every refusal names the first problem.
import type { Expr } from './expr'
import { stripControls, stripName } from './text'
import { parseTime } from './time'
import { ChartError } from './types'
import type { ChartData, Point, Series, XKind } from './types'

/** Series one input may carry; renderers draw fewer (braille 8, sparklines 20) and count the rest. */
export const MAX_INPUT_SERIES = 50
/** Points per inline series. */
export const MAX_INLINE_POINTS = 5000
/** Rows one table may hold. */
export const MAX_ROWS = 200_000
/** Columns one table may hold. */
export const MAX_COLUMNS = 200
/**
 * Cells one table may hold: rows times columns, a short row counted at full
 * width, since charting it costs as much. Checked as the text is read, before
 * its rows are built, so that no text up to 4 MiB costs more than about a
 * second or 200 MB to chart (a million cells cost about 300 MB).
 */
export const MAX_CELLS = 500_000
/** What a table too large to chart can do instead. */
const SHRINK = 'Aggregate the rows (a coarser time bucket), or write only the columns to chart.'
/**
 * Arrays and objects JSON text may open, counted before it is parsed, since
 * parsing builds every one: 50 series of 5000 [x, value] points open 250,051.
 */
export const MAX_JSON_CONTAINERS = 300_000
/** Markdown tables one text may hold; the richest is charted. */
export const MAX_TABLES = 1000
/** Series one table may split into; the renderers draw the largest and count the rest. */
export const MAX_TABLE_SERIES = 1000
export const NAME_MAX = 100
export const UNIT_MAX = 40
export const TITLE_MAX = 200
/** 2100-01-01: later times are not epoch ms a chart can label. */
const MAX_TIME_MS = 4_102_444_800_000

/** Column names read as a time (or numeric x) column, lowercase. */
const X_NAMES = ['time', 't', 'ts', 'timestamp', 'datetime', 'date', 'bucket', 'minute', 'hour', 'day', 'week', 'month', 'interval', 'period', 'time_sec', 'time_ms', 'event_time', 'x']
/** Text read as a missing value, not as a label. */
const MISSING = new Set(['', 'null', 'nan', 'none', 'n/a', 'na', '-', 'undefined'])

export type Table = {
  readonly columns: readonly string[]
  readonly rows: readonly Readonly<Record<string, unknown>>[]
}

export type TableOptions = {
  readonly title: string
  readonly unit?: string
  /** The x column. Default: one named like `time` or `x` whose values parse, else the first column of date strings, else the row number. */
  readonly x?: string
  /** The value columns. Default: every column, other than x and the split ones, whose values are all numbers. */
  readonly columns?: readonly string[]
  /** Text columns that name the series (long format, one series per distinct value). Default: every text column. */
  readonly split?: readonly string[]
}

// --- inline series ---------------------------------------------------------------

/**
 * Tool input `series` to Series and the x kind: each item `{ name?, unit?,
 * values }` (x is 1, 2, 3, ...) or `{ name?, unit?, points: [[x, value], ...] }`.
 * Every series uses the same form. x is time when every x parses as one
 * (ISO 8601, epoch seconds 1e9 to 1e11, epoch ms 1e12 to 1e14), plain numbers
 * when every x is a finite number, else refused. Values are numbers, numeric
 * strings or null (a gap). Points are sorted by x.
 */
export function parseSeries(input: unknown): { series: Series[]; x: XKind } {
  if (!Array.isArray(input) || input.length === 0) throw bad('series must be a non-empty array of { name, values } or { name, points }.')
  if (input.length > MAX_INPUT_SERIES) throw bad(`at most ${MAX_INPUT_SERIES} series, got ${input.length}.`)
  type Raw = { name: string; unit?: string; xs: unknown[]; vs: (number | null)[] }
  const raws: Raw[] = []
  let form: 'values' | 'points' | undefined
  input.forEach((item: unknown, i) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) throw bad(`series ${i + 1} is not an object.`)
    const o = item as Readonly<Record<string, unknown>>
    const name = nameOf(o.name, `series ${i + 1}`)
    const unit = unitOf(o.unit, `series "${errorName(name)}" unit`)
    const hasValues = o.values !== undefined
    const hasPoints = o.points !== undefined
    if (hasValues === hasPoints) throw bad(`series "${errorName(name)}" needs exactly one of values or points.`)
    const mine = hasValues ? 'values' : 'points'
    if (form !== undefined && form !== mine) throw bad('use values for every series, or points for every series.')
    form = mine
    const list = hasValues ? o.values : o.points
    if (!Array.isArray(list) || list.length === 0) throw bad(`series "${errorName(name)}" ${mine} must be a non-empty array.`)
    if (list.length > MAX_INLINE_POINTS) throw bad(`series "${errorName(name)}" has ${list.length} ${mine}; the limit is ${MAX_INLINE_POINTS}. Write the data to a file and pass file instead.`)
    const xs: unknown[] = []
    const vs: (number | null)[] = []
    list.forEach((p: unknown, j) => {
      if (hasValues) {
        xs.push(j + 1)
        vs.push(valueOf(p, () => `series "${errorName(name)}" value ${j + 1}`))
        return
      }
      if (!Array.isArray(p) || p.length !== 2) throw bad(`series "${errorName(name)}" point ${j + 1} must be [x, value].`)
      xs.push(p[0])
      vs.push(valueOf(p[1], () => `series "${errorName(name)}" point ${j + 1} value`))
    })
    raws.push({ name, ...(unit !== undefined ? { unit } : {}), xs, vs })
  })
  const x = xKindOf(raws.flatMap(r => r.xs), 'x')
  const series = raws.map((r): Series => {
    const points: Point[] = r.xs.map((t, j): Point => [toX(t, x)!, r.vs[j]!]).sort((a, b) => a[0] - b[0])
    return { name: r.name, ...(r.unit !== undefined ? { unit: r.unit } : {}), points }
  })
  return { series, x }
}

/** Inline tool input `{ title?, unit?, series }` to ChartData over the points' own x extent. */
export function inlineChart(input: { readonly title?: unknown; readonly unit?: unknown; readonly series?: unknown }): ChartData {
  const { series, x } = parseSeries(input.series)
  const fromData = typeof input.series === 'object' && input.series !== null && DATA_SERIES.has(input.series)
  return finish(series, x, titleOf(input.title, 'Chart'), unitOf(input.unit, 'unit'), fromData)
}

/** Series lists read out of a file or a result: inlineChart marks their names as the data's. */
const DATA_SERIES = new WeakSet<object>()

/** `{ series }` for a series list read from the data, remembered as the data's. */
function dataSeries(list: unknown[]): { series: unknown } {
  DATA_SERIES.add(list)
  return { series: list }
}

// --- tables -----------------------------------------------------------------------

/**
 * A file's text to a table, or to inline series when the JSON already has
 * that shape. JSON (text starting with `[` or `{`): an array of row objects;
 * an array of arrays, under a header row or with columns named by position
 * (`0`, `1`, ...); `{ data: [...] }`; `{ rows, columns? }`; an object of
 * equal-length column arrays; `{ series: [...] }` / an array of
 * `{ name, values | points }`; an object of objects, a row per key (named in
 * a `key` column); or an object of numbers, one row. Text holding
 * a markdown pipe table (a header row, then a `---` row) is read as that table,
 * or, when it holds several, the one with the most numeric cells. Anything else
 * is CSV or TSV with a header row (the delimiter is the one of tab, comma or
 * semicolon the header holds most of), RFC 4180 quotes allowed. Every shape
 * is held to MAX_COLUMNS, MAX_ROWS and MAX_CELLS before its rows are built.
 */
export function parseTableText(text: string): { table: Table } | { series: unknown } {
  const body = text.replace(/^\uFEFF/, '')
  const head = body.trimStart()[0]
  if (head === '[' || head === '{') return fromJson(parseJson(body, 'the file starts like JSON but does not parse'))
  // Every markdown table holds a pipe: text with none skips the search.
  const tables = body.includes('|') ? parseMarkdownTables(body) : []
  if (tables.length > 0) return { table: richestTable(tables) }
  return { table: parseDelimited(body) }
}

/** JSON text's value at `path` (see selectPath), read as parseTableText reads JSON. */
export function parseJsonAt(text: string, path: string): { table: Table } | { series: unknown } {
  const body = text.replace(/^\uFEFF/, '').trim()
  if (body[0] !== '[' && body[0] !== '{') throw bad('path picks data out of JSON, and this is not JSON.')
  return fromJson(selectPath(parseJson(body, 'it starts like JSON but does not parse'), path))
}

/** JSON text parsed, once its arrays and objects are counted (checkJsonSize). */
function parseJson(body: string, failure: string): unknown {
  checkJsonSize(body)
  try {
    return JSON.parse(body)
  } catch (e) {
    throw bad(`${failure}: ${parseReason(e)}.`)
  }
}

/**
 * Refuses JSON text that opens more than MAX_JSON_CONTAINERS arrays and
 * objects, before JSON.parse builds them: 4 MiB of `[],` alone would build
 * 1.4 million arrays. Quoted text is skipped. Each one takes at least two
 * characters, so shorter text is not scanned.
 */
function checkJsonSize(text: string): void {
  if (text.length <= 2 * MAX_JSON_CONTAINERS) return
  let count = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i)
    if (quoted) {
      if (c === BACKSLASH) i++
      else if (c === QUOTE) quoted = false
    } else if (c === QUOTE) quoted = true
    else if ((c === OPEN_BRACKET || c === OPEN_BRACE) && ++count > MAX_JSON_CONTAINERS) {
      throw tooLarge(`the JSON holds more than ${MAX_JSON_CONTAINERS} arrays and objects; the limit is ${MAX_JSON_CONTAINERS}.`)
    }
  }
}

/**
 * The value at a dot path in parsed JSON: object keys and array indexes
 * (`data.items`, `0.price`). Throws naming the first step that is missing,
 * and what is there instead.
 */
export function selectPath(json: unknown, path: string): unknown {
  const steps = path.split('.')
  let at = json
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const where = steps.slice(0, i + 1).join('.')
    if (Array.isArray(at)) {
      if (!/^\d+$/.test(step)) throw bad(`path "${where}": there is an array of ${at.length} items there; pick one by its index, from 0.`)
      if (Number(step) >= at.length) throw bad(`path "${where}": the array there holds ${at.length} items.`)
      at = at[Number(step)]
    } else if (isRecord(at)) {
      if (!Object.prototype.hasOwnProperty.call(at, step)) {
        const keys = Object.keys(at)
        throw bad(`path "${where}" is not in the JSON. Keys there: ${nameList(keys)}.`)
      }
      at = at[step]
    } else {
      throw bad(`path "${where}": there is ${kindOf(at)} there, not an object or an array.`)
    }
  }
  return at
}

/**
 * The pipe tables in markdown text, in order: a header row of at least two
 * cells, a separator row of `---` cells, then every following row with as
 * many cells. Leading and trailing pipes are optional; `\|` is a literal pipe.
 * Bold, italic and code marks around a whole cell are dropped. Every table is
 * held to MAX_COLUMNS and MAX_ROWS, all of them together to MAX_CELLS, and
 * the text to MAX_TABLES tables.
 */
export function parseMarkdownTables(text: string): Table[] {
  const lines = text.split(/\r?\n/)
  const tables: Table[] = []
  let cells = 0
  for (let i = 0; i + 1 < lines.length; i++) {
    // A table is a header row over a separator row. Separator rows are rare, and cheap to rule out, so they are looked for first.
    if (!maybeSeparator(lines[i + 1]!)) continue
    const sep = pipeCells(lines[i + 1]!)
    if (sep === undefined || sep.length < 2 || !sep.every(c => /^:?-{3,}:?$/.test(c))) continue
    const header = pipeCells(lines[i]!)
    if (header === undefined || header.length !== sep.length) continue
    if (header.length > MAX_COLUMNS) throw tooLarge(`a table has more than ${MAX_COLUMNS} columns; the limit is ${MAX_COLUMNS}.`)
    if (tables.length >= MAX_TABLES) throw tooLarge(`the text holds more than ${MAX_TABLES} tables; the limit is ${MAX_TABLES}.`)
    const columns = uniqueNames(header.map((h, k) => stripName(markdownCell(h)).trim() || `column ${k + 1}`))
    const rows: Record<string, unknown>[] = []
    let j = i + 2
    for (; j < lines.length; j++) {
      const cellsOfRow = pipeCells(lines[j]!)
      if (cellsOfRow === undefined || cellsOfRow.length !== columns.length) break
      if (rows.length >= MAX_ROWS) throw tooLarge(`a table has more than ${MAX_ROWS} rows; the limit is ${MAX_ROWS}. ${SHRINK}`)
      cells += columns.length
      if (cells > MAX_CELLS) throw tooLarge(`the tables hold more than ${MAX_CELLS} cells (rows times columns); the limit is ${MAX_CELLS}. ${SHRINK}`)
      const row: Record<string, unknown> = {}
      for (let k = 0; k < columns.length; k++) setCell(row, columns[k]!, markdownCell(cellsOfRow[k]!))
      rows.push(row)
    }
    tables.push({ columns, rows })
    i = j - 1
  }
  return tables
}

/** A line's pipe-separated cells, trimmed; at most MAX_COLUMNS + 1 of them, so that a longer list reads as too wide without being built. */
function pipeCells(line: string): string[] | undefined {
  let s = line.trim()
  if (!s.includes('|')) return undefined
  if (s.startsWith('|')) s = s.slice(1)
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1)
  return s.split(/(?<!\\)\|/, MAX_COLUMNS + 1).map(c => c.trim().replace(/\\\|/g, '|'))
}

/** Whether a line could be a separator row: pipes, dashes, colons and blanks only, with a run of three dashes. */
function maybeSeparator(line: string): boolean {
  if (!line.includes('---') || !line.includes('|')) return false
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i)
    if (c !== PIPE && c !== DASH && c !== COLON && c !== SPACE && c !== TAB && !/\s/.test(line[i]!)) return false
  }
  return true
}

function markdownCell(cell: string): string {
  return stripControls(cell.replace(/^(\*\*|__|\*|_|`)(.+)\1$/, '$2')).trim()
}

/** The table with the most numeric cells (numeric columns times rows); the first on a tie. */
function richestTable(tables: readonly Table[]): Table {
  let best = tables[0]!
  let bestScore = -1
  for (const t of tables) {
    const numeric = t.columns.filter(c => t.rows.some(r => !isMissing(r[c])) && t.rows.every(r => isMissing(r[c]) || numberOf(r[c]) !== undefined)).length
    const score = numeric * t.rows.length
    if (score > bestScore) {
      best = t
      bestScore = score
    }
  }
  return best
}

function fromJson(json: unknown, depth = 0): { table: Table } | { series: unknown } {
  if (depth > 2) throw bad('the JSON shape is not one this tool reads (rows, columns or series).')
  if (Array.isArray(json)) {
    if (json.length === 0) return { table: { columns: [], rows: [] } }
    const first = json[0]
    if (isRecord(first) && typeof first.name === 'string' && (Array.isArray(first.values) || Array.isArray(first.points))) return dataSeries(json)
    if (json.every(isRecord)) {
      const rows = json as Record<string, unknown>[]
      const columns = columnsOf(rows)
      checkTableSize(rows.length, columns.length, 'the JSON')
      return { table: { columns, rows } }
    }
    if (json.every(Array.isArray)) {
      const arrays = json as unknown[][]
      const head = arrays[0]!
      if (head.length > MAX_COLUMNS) throw tooLarge(`the arrays hold ${head.length} values; the limit is ${MAX_COLUMNS} columns.`)
      if (isHeaderRow(head)) return { table: rowsFromArrays(head as string[], arrays, 1) }
      // No header row: the columns are named by position, "0", "1", ...
      const width = arrays.reduce((n, a) => Math.max(n, a.length), 0)
      if (width > MAX_COLUMNS) throw tooLarge(`the arrays hold ${width} values; the limit is ${MAX_COLUMNS} columns.`)
      return { table: rowsFromArrays(Array.from({ length: width }, (_, i) => String(i)), arrays, 0) }
    }
    throw bad('a JSON array must hold row objects, or arrays (under a header row, or with columns named by position: 0, 1, ...).')
  }
  if (!isRecord(json)) throw bad('the JSON is neither an array nor an object.')
  if (Array.isArray(json.series)) return dataSeries(json.series)
  if (Array.isArray(json.data)) return fromJson(json.data, depth + 1)
  if (Array.isArray(json.rows)) {
    const rows = json.rows as unknown[]
    let cols: string[] | undefined
    if (Array.isArray(json.columns)) {
      if (json.columns.length > MAX_COLUMNS) throw tooLarge(`the JSON names ${json.columns.length} columns; the limit is ${MAX_COLUMNS}.`)
      cols = json.columns.map(c => (isRecord(c) ? String(c.name ?? c.text ?? '') : String(c)))
    }
    if (rows.every(isRecord)) {
      const records = rows as Record<string, unknown>[]
      const columns = cols && cols.length > 0 ? [...new Set(cols)] : columnsOf(records)
      checkTableSize(records.length, columns.length, 'the JSON')
      return { table: { columns, rows: records } }
    }
    if (rows.every(Array.isArray) && cols !== undefined) return { table: rowsFromArrays(cols, rows as unknown[][], 0) }
    throw bad('rows must be objects, or arrays with a columns list.')
  }
  const keys = Object.keys(json)
  if (keys.length > 0 && keys.every(k => Array.isArray(json[k]))) {
    const n = (json[keys[0]!] as unknown[]).length
    if (!keys.every(k => (json[k] as unknown[]).length === n)) throw bad('column arrays must all have the same length.')
    checkTableSize(n, keys.length, 'the JSON')
    const rows: Record<string, unknown>[] = []
    for (let i = 0; i < n; i++) {
      const row: Record<string, unknown> = {}
      for (const k of keys) setCell(row, k, (json[k] as unknown[])[i])
      rows.push(row)
    }
    return { table: { columns: keys, rows } }
  }
  // An object of objects ({ "bitcoin": { "usd": 1 }, ... }): a row per key, named in a `key` column.
  if (keys.length > 0 && keys.every(k => isRecord(json[k]))) {
    if (keys.length > MAX_ROWS) throw tooLarge(`the object has ${keys.length} keys; the limit is ${MAX_ROWS} rows.`)
    const inner = keys.map(k => plainFields(json[k] as Record<string, unknown>))
    const fields = columnsOf(inner)
    const taken = new Set(fields)
    let key = 'key'
    for (let n = 2; taken.has(key); n++) key = `key ${n}`
    checkTableSize(keys.length, fields.length + 1, 'the JSON')
    return { table: { columns: [key, ...fields], rows: keys.map((k, i) => ({ [key]: k, ...inner[i] })) } }
  }
  // An object of numbers ({ "price": "48110.77", "time": "..." }): one row.
  const plain = plainFields(json)
  const columns = Object.keys(plain)
  if (columns.length > 0) {
    checkTableSize(1, columns.length, 'the JSON')
    return { table: { columns, rows: [plain] } }
  }
  throw bad('the JSON shape is not one this tool reads: use row objects, { rows }, { data }, column arrays, { series }, an object of objects, or an object of numbers. A live query picks nested data with path.')
}

/** A header row: names, none of them a number or a time. */
function isHeaderRow(row: readonly unknown[]): boolean {
  return row.length > 0 && row.every(h => typeof h === 'string' && h.trim() !== '' && numberOf(h) === undefined && parseTime(h) === undefined)
}

/**
 * The fields of an object a chart can use: numbers and numeric strings (its
 * values), nulls (gaps), and a time named like `time` (its x). Text, booleans
 * and nested values are left out: each would split the series by its value.
 */
function plainFields(obj: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || numberOf(v) !== undefined || (X_NAMES.includes(k.toLowerCase()) && parseTime(v) !== undefined)) setCell(out, k, v)
  }
  return out
}

/** Rows from arrays (those from `start` on), a cell per column by position (a repeated column name is numbered, `v`, `v 2`, ..., so no column is lost); checked against the caps before any is built. */
function rowsFromArrays(names: readonly string[], arrays: readonly unknown[][], start: number): Table {
  checkTableSize(arrays.length - start, names.length, 'the JSON')
  const columns = uniqueNames(names)
  const rows: Record<string, unknown>[] = []
  for (let i = start; i < arrays.length; i++) {
    const a = arrays[i]!
    const row: Record<string, unknown> = {}
    // A short array leaves its last cells out: they read as missing.
    for (let k = 0; k < columns.length && k < a.length; k++) setCell(row, columns[k]!, a[k])
    rows.push(row)
  }
  return { columns, rows }
}

/** The keys of the first 100 rows, in the order first seen; refused past MAX_COLUMNS. */
function columnsOf(rows: readonly Readonly<Record<string, unknown>>[]): string[] {
  const seen = new Set<string>()
  for (let i = 0; i < rows.length && i < 100; i++) {
    for (const k of Object.keys(rows[i]!)) {
      seen.add(k)
      if (seen.size > MAX_COLUMNS) throw tooLarge(`the rows hold more than ${MAX_COLUMNS} keys; the limit is ${MAX_COLUMNS} columns.`)
    }
  }
  return [...seen]
}

/** CSV or TSV with a header row; RFC 4180 quoting; blank lines skipped. Held to MAX_COLUMNS, MAX_ROWS and MAX_CELLS as it is read. */
export function parseDelimited(text: string): Table {
  const delim = delimiterOf(text)
  const n = text.length
  let header: string[] | undefined
  const rows: Record<string, unknown>[] = []
  let record: string[] = []
  /** Whether the record holds a field that is not blank, one past the header's width included. */
  let filled = false
  /** The field's text before the run of plain characters under way, and where that run starts. */
  let field = ''
  let start = 0
  let quoted = false
  const endField = (end: number) => {
    const value = start < end ? field + text.slice(start, end) : field
    field = ''
    if (!filled && value.trim() !== '') filled = true
    if (header === undefined) {
      // A blank line before the header is skipped however many delimiters it holds.
      if (record.length < MAX_COLUMNS) record.push(value)
      else if (filled) throw tooLarge(`the table has more than ${MAX_COLUMNS} columns; the limit is ${MAX_COLUMNS}.`)
    } else if (record.length < header.length) record.push(value)
  }
  const endRecord = () => {
    if (filled) {
      // A repeated name is numbered (v, v 2, ...), as a markdown table's is, so no column is lost.
      if (header === undefined) header = uniqueNames(record.map((h, i) => stripName(h).trim() || `column ${i + 1}`))
      else {
        if (rows.length >= MAX_ROWS) throw tooLarge(`the table has more than ${MAX_ROWS} rows; the limit is ${MAX_ROWS}. ${SHRINK}`)
        if ((rows.length + 1) * header.length > MAX_CELLS) throw tooManyCells(header.length)
        const row: Record<string, unknown> = {}
        for (let k = 0; k < record.length; k++) setCell(row, header[k]!, record[k])
        rows.push(row)
      }
    }
    record = []
    filled = false
  }
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i)
    if (quoted) {
      if (c === QUOTE) {
        field += text.slice(start, i)
        if (text.charCodeAt(i + 1) === QUOTE) {
          field += '"'
          i++
        } else quoted = false
        start = i + 1
      }
      continue
    }
    // A quote opens a quoted field only where the field starts.
    if (c === QUOTE && start === i && field === '') {
      quoted = true
      start = i + 1
    } else if (c === delim) {
      endField(i)
      start = i + 1
    } else if (c === LF || c === CR) {
      endField(i)
      endRecord()
      if (c === CR && text.charCodeAt(i + 1) === LF) i++
      start = i + 1
    }
  }
  endField(n)
  endRecord()
  if (header === undefined) throw bad('the file is empty.')
  return { columns: header, rows }
}

/** The one of tab, comma and semicolon the first line holds most of (a tie goes to the first); comma when it holds none. */
function delimiterOf(text: string): number {
  const end = text.indexOf('\n')
  const stop = end < 0 ? text.length : end
  let tab = 0
  let comma = 0
  let semicolon = 0
  for (let i = 0; i < stop; i++) {
    const c = text.charCodeAt(i)
    if (c === TAB) tab++
    else if (c === COMMA) comma++
    else if (c === SEMICOLON) semicolon++
  }
  if (tab > 0 && tab >= comma && tab >= semicolon) return TAB
  if (semicolon > comma) return SEMICOLON
  return COMMA
}

/**
 * Rows to series. x is `opts.x`, else a column named like `time` or `x`
 * whose values parse, else the first column of date strings, else the row
 * number (1, 2, 3, ...). Value columns are `opts.columns`, else every other
 * column whose non-empty values are all numbers. Text columns (`opts.split`,
 * else every remaining text column) make it long format: one series per
 * distinct label (`host`, or `host / region`), with the value column's name
 * added when there are several. The work is linear in the table's cells,
 * which the caps bound.
 */
export function tableToChart(table: Table, opts: TableOptions): ChartData {
  const rows = table.rows
  const columns = [...new Set(table.columns.length > 0 ? table.columns : columnsOf(rows))]
  checkTableSize(rows.length, columns.length, 'the table')
  const has = new Set(columns)
  const need = (c: string, what: string) => {
    if (!has.has(c)) throw bad(`${what} "${errorName(c)}" is not a column. Columns: ${nameList(columns)}.`)
  }
  if (rows.length === 0) throw new ChartError('no-data', 'the table has no rows.')

  if (opts.x !== undefined) need(opts.x, 'x')
  const xCol = opts.x ?? findXColumn(columns, rows)
  // Each row's x (undefined where it is missing), read once.
  const { x, xs } = xCol === undefined ? { x: 'number' as const, xs: rows.map((_, i) => i + 1) } : readX(rows, xCol)
  const others = columns.filter(c => c !== xCol)
  const isNumeric = (c: string) => rows.some(r => !isMissing(r[c])) && rows.every(r => isMissing(r[c]) || numberOf(r[c]) !== undefined)
  let values: string[]
  if (opts.columns !== undefined && opts.columns.length > 0) {
    values = [...new Set(opts.columns)]
    for (const c of values) {
      need(c, 'column')
      // A named column may be empty (its series is all gaps), never text.
      if (!rows.every(r => isMissing(r[c]) || numberOf(r[c]) !== undefined)) throw bad(`column "${errorName(c)}" is not numeric.`)
    }
  } else {
    const split = new Set(opts.split ?? [])
    values = others.filter(c => !split.has(c) && isNumeric(c))
  }
  if (values.length === 0) {
    if (others.some(c => rows.every(r => isMissing(r[c])))) throw new ChartError('no-data', 'every value is empty.')
    throw bad(`no numeric column to chart. Columns: ${nameList(columns)}.`)
  }
  let labels: string[]
  if (opts.split !== undefined) {
    for (const c of opts.split) need(c, 'split')
    labels = [...new Set(opts.split)]
  } else {
    const valueSet = new Set(values)
    labels = others.filter(c => !valueSet.has(c) && rows.some(r => !isMissing(r[c]) && numberOf(r[c]) === undefined))
  }

  // Each value column's name as drawn: cleaned, then numbered where it cleans like another's (v, and v with a
  // zero-width space, draw as v and v 2), so no two series share a name. One that cleans to nothing stays blank.
  const cleaned = values.map(c => stripName(c).trim())
  const shown = uniqueNames(cleaned).map((name, k) => (cleaned[k] === '' ? '' : name))

  // The rows with an x, in x order (a stable sort: equal x keep their order).
  const order: number[] = []
  for (let i = 0; i < rows.length; i++) if (xs[i] !== undefined) order.push(i)
  order.sort((a, b) => xs[a]! - xs[b]!)
  // A series per label and value column. The label is cleaned once per row, and finds its row of series with one lookup.
  type Slot = { readonly name: string; readonly points: Point[] }
  const slots: Slot[] = []
  const byLabel = new Map<string, (Slot | undefined)[]>()
  for (const i of order) {
    const r = rows[i]!
    const t = xs[i]!
    const label = labels.length === 0 ? '' : stripName(labels.length === 1 ? labelOf(r[labels[0]!]) : labels.map(c => labelOf(r[c])).join(' / ')).trim()
    let line = byLabel.get(label)
    if (line === undefined) byLabel.set(label, (line = []))
    for (let k = 0; k < values.length; k++) {
      const c = values[k]!
      let slot = line[k]
      if (slot === undefined) {
        if (slots.length >= MAX_TABLE_SERIES) {
          throw tooLarge(labels.length > 0 ? `splitting by ${nameList(labels)} gives more than ${MAX_TABLE_SERIES} series. Pass split or columns to narrow it.` : `the columns give more than ${MAX_TABLE_SERIES} series. Pass columns to narrow it.`)
        }
        const column = shown[k]!
        const name = labels.length === 0 ? column : values.length > 1 ? `${label} ${column}`.trim() : label
        slot = line[k] = { name: (name || column || `series ${slots.length + 1}`).slice(0, NAME_MAX), points: [] }
        slots.push(slot)
      }
      const v = r[c]
      slot.points.push([t, isMissing(v) ? null : (numberOf(v) ?? null)])
    }
  }
  const series = slots.map(s => ({ name: s.name, points: s.points }))
  // Names are the data's unless they are the value columns the model named, unsplit.
  const namesFromData = labels.length > 0 || opts.columns === undefined || opts.columns.length === 0
  return finish(series, x, titleOf(opts.title, 'Chart'), unitOf(opts.unit, 'unit'), namesFromData)
}

/** One derived column: its name and the expression that computes it from a row. */
export type DerivedColumn = { readonly name: string; readonly expr: Expr }

/**
 * `table` with one column per derived series, computed per row from the
 * row's numeric cells, beside the x column (`x`, else the one tableToChart
 * would find) and the text columns, so tableToChart places and splits them
 * as before. With `strict`, an expression that names a column the table
 * lacks is refused, naming the columns it has; without it (a later poll of a
 * source that may drop a column) that value is a gap.
 */
export function deriveTable(table: Table, derived: readonly DerivedColumn[], opts: { readonly x?: string; readonly strict: boolean }): { table: Table; x?: string } {
  const rows = table.rows
  const columns = [...new Set(table.columns.length > 0 ? table.columns : columnsOf(rows))]
  if (rows.length === 0) throw new ChartError('no-data', 'the table has no rows.')
  checkTableSize(rows.length, columns.length, 'the table')
  const has = new Set(columns)
  if (opts.x !== undefined && !has.has(opts.x)) throw bad(`x "${errorName(opts.x)}" is not a column. Columns: ${nameList(columns)}.`)
  if (opts.strict) {
    for (const d of derived) {
      const missing = d.expr.columns.find(c => !has.has(c))
      if (missing !== undefined) throw bad(`expr "${d.expr.text}" names "${errorName(missing)}", which is not a column. Columns: ${nameList(columns)}.`)
    }
  }
  const x = opts.x ?? findXColumn(columns, rows)
  const names = new Set(derived.map(d => d.name))
  if (x !== undefined && names.has(x)) throw bad(`a series is named "${errorName(x)}", like the x column.`)
  const text = columns.filter(c => c !== x && !names.has(c) && rows.some(r => !isMissing(r[c]) && numberOf(r[c]) === undefined))
  const keep = x === undefined ? text : [x, ...text]
  // The derived table is charted whole, so it is held to the caps before a row of it is computed.
  checkTableSize(rows.length, keep.length + names.size, 'the derived table')
  const out = rows.map(r => {
    const row: Record<string, unknown> = {}
    for (const c of keep) setCell(row, c, r[c])
    for (const d of derived) setCell(row, d.name, d.expr.evaluate(c => (isMissing(r[c]) ? null : numberOf(r[c]))))
    return row
  })
  return { table: { columns: [...keep, ...names], rows: out }, ...(x !== undefined ? { x } : {}) }
}

/** The x column tableToChart would use: `x` when named, else one named like `time` whose values parse, else the first column of date strings; undefined for the row number. */
export function xColumnOf(table: Table, x?: string): string | undefined {
  if (x !== undefined) return x
  return findXColumn(table.columns.length > 0 ? table.columns : columnsOf(table.rows), table.rows)
}

/**
 * `table` and its x column: `x`, or the one tableToChart would find, else a
 * new first column (`time`, or `time 2` when that is taken) holding `now` in
 * every row, so a source that answers current values only gives a point per
 * poll, at the poll's time.
 */
export function stampTime(table: Table, now: number, x?: string): { table: Table; x: string } {
  const found = xColumnOf(table, x)
  if (found !== undefined) return { table, x: found }
  const columns = table.columns.length > 0 ? table.columns : columnsOf(table.rows)
  const taken = new Set(columns)
  let name = 'time'
  for (let n = 2; taken.has(name); n++) name = `time ${n}`
  return { table: { columns: [name, ...columns], rows: table.rows.map(r => ({ ...r, [name]: now })) }, x: name }
}

// --- shared -------------------------------------------------------------------------

/** Refuses a table past MAX_COLUMNS, MAX_ROWS or MAX_CELLS, before anything is built from it. */
function checkTableSize(rows: number, columns: number, what: string): void {
  if (columns > MAX_COLUMNS) throw tooLarge(`${what} has ${columns} columns; the limit is ${MAX_COLUMNS}.`)
  if (rows > MAX_ROWS) throw tooLarge(`${what} has ${rows} rows; the limit is ${MAX_ROWS}. ${SHRINK}`)
  if (rows * columns > MAX_CELLS) throw tooLarge(`${what} has ${rows} rows of ${columns} columns; the limit is ${MAX_CELLS} cells (rows times columns). ${SHRINK}`)
}

function tooManyCells(columns: number): ChartError {
  return tooLarge(`the table has more than ${Math.floor(MAX_CELLS / columns)} rows of ${columns} columns; the limit is ${MAX_CELLS} cells (rows times columns). ${SHRINK}`)
}

/**
 * `names` with each repeat numbered (`p95`, `p95 2`, ...), in time linear in
 * the names. A repeat never takes a name `names` holds, wherever that comes:
 * `v, v, v 2` gives `v, v 3, v 2`, so `v 2` still names its own column.
 */
function uniqueNames(names: readonly string[]): string[] {
  const taken = new Set(names)
  const seen = new Set<string>()
  /** Per name, the number its next repeat tries first: every one below it is taken. */
  const next = new Map<string, number>()
  return names.map(base => {
    if (!seen.has(base)) {
      seen.add(base)
      return base
    }
    let n = next.get(base) ?? 2
    let name: string
    while (taken.has((name = `${base} ${n}`))) n++
    next.set(base, n + 1)
    taken.add(name)
    return name
  })
}

/** Sets a row's cell as its own property, a column named `__proto__` included. */
function setCell(row: Record<string, unknown>, column: string, value: unknown): void {
  if (column === '__proto__') Object.defineProperty(row, column, { value, enumerable: true, writable: true, configurable: true })
  else row[column] = value
}

function finish(series: Series[], x: XKind, title: string, unit: string | undefined, namesFromData = false): ChartData {
  let from = Infinity
  let to = -Infinity
  let points = 0
  let values = 0
  for (const s of series) {
    for (let i = 0; i < s.points.length; i++) {
      const p = s.points[i]!
      const t = p[0]
      if (t < from) from = t
      if (t > to) to = t
      points++
      if (p[1] !== null) values++
    }
  }
  if (points === 0) throw new ChartError('no-data', 'there are no points.')
  if (values === 0) throw new ChartError('no-data', 'every value is empty.')
  if (x === 'time' && to > MAX_TIME_MS) throw bad('times must be before 2100: epoch seconds, epoch ms or ISO 8601.')
  return { title, ...(unit !== undefined ? { unit } : {}), x, series, from, to, ...(namesFromData ? { namesFromData: true } : {}) }
}

/** `time` when every value parses as a time, `number` when every value is a finite number; refused otherwise. */
function xKindOf(values: readonly unknown[], what: string): XKind {
  if (values.length > 0 && values.every(v => parseTime(v) !== undefined)) return 'time'
  const bad1 = values.find(v => numberOf(v) === undefined)
  if (bad1 === undefined) return 'number'
  throw bad(`${what} mixes or holds values that are neither times nor numbers, such as ${kindOf(bad1)}. Times: ISO 8601, epoch seconds or epoch ms.`)
}

/**
 * Column `col`'s values as x: times when every present one parses as a time,
 * numbers when every one is a finite number, refused otherwise. A missing
 * value leaves its row's x undefined. Each value is read once or twice, and
 * nothing is copied but the x values.
 */
function readX(rows: readonly Readonly<Record<string, unknown>>[], col: string): { x: XKind; xs: (number | undefined)[] } {
  const xs: (number | undefined)[] = new Array(rows.length).fill(undefined)
  let present = 0
  let times = true
  for (let i = 0; i < rows.length && times; i++) {
    const v = rows[i]![col]
    if (isMissing(v)) continue
    present++
    const t = parseTime(v)
    if (t === undefined) times = false
    else xs[i] = t
  }
  if (times && present > 0) return { x: 'time', xs }
  for (let i = 0; i < rows.length; i++) {
    const v = rows[i]![col]
    if (isMissing(v)) {
      xs[i] = undefined
      continue
    }
    const n = numberOf(v)
    if (n === undefined) throw bad(`column "${errorName(col)}" mixes or holds values that are neither times nor numbers, such as ${kindOf(v)} in row ${i + 1}. Times: ISO 8601, epoch seconds or epoch ms.`)
    xs[i] = n
  }
  return { x: 'number', xs }
}

/** What a value is, without the value: data may hold text written for whoever reads the error. */
export function kindOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return `an array of ${v.length} ${v.length === 1 ? 'item' : 'items'}`
  switch (typeof v) {
    case 'string':
      return v.trim() === '' ? 'a blank string' : `a string of ${v.length} ${v.length === 1 ? 'character' : 'characters'}`
    case 'number':
      return Number.isFinite(v) ? 'a number' : 'a number that is not finite'
    case 'boolean':
      return 'a boolean'
    case 'object':
      return 'an object'
    case 'undefined':
      return 'nothing'
    default:
      return `a ${typeof v}`
  }
}

/** Names an error lists at most, and the characters it shows of each. */
const LIST_MAX = 10
const ERROR_NAME_MAX = 40

/** Names for an error: the first 10, each cleaned and cut to 40 characters (a blank one shown as ""), then how many more. */
export function nameList(names: readonly string[]): string {
  const shown = names.slice(0, LIST_MAX).map(n => errorName(n) || '""')
  const more = names.length - shown.length
  return `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`
}

/** One name for an error, cleaned as a drawn name is (stripName) and cut to 40 characters: a name may come from the data, and only the start of it says which one is meant. */
export function errorName(name: string): string {
  const clean = stripName(String(name)).trim()
  return clean.length > ERROR_NAME_MAX ? `${clean.slice(0, ERROR_NAME_MAX)}...` : clean
}

/**
 * Why JSON.parse failed, cut where the engine starts to quote: what it
 * quotes (the bad token, a snippet) is the data's. A mark of JSON's own
 * grammar in single quotes, standing alone (`Expected ']'`), is the parser's
 * and is kept; one that runs on into text (`"{"password`) opens a snippet.
 */
function parseReason(e: unknown): string {
  const message = stripControls(e instanceof Error ? e.message : String(e))
  const cut = message.replace(/'([[\]{}:,])'(?=[\s,.;)]|$)|["'`][\s\S]*$/g, (m: string, mark: string | undefined) => (mark === undefined ? '' : m))
  return cut.replace(/[\s,.:;(]+$/, '').slice(0, 200) || 'unknown error'
}

function toX(v: unknown, x: XKind): number | undefined {
  return x === 'time' ? parseTime(v) : numberOf(v)
}

function findXColumn(columns: readonly string[], rows: readonly Readonly<Record<string, unknown>>[]): string | undefined {
  const sample = rows.slice(0, 50)
  const present = (c: string) => sample.map(r => r[c]).filter(v => !isMissing(v))
  const parses = (c: string) => {
    const values = present(c)
    return values.length > 0 && (values.every(v => parseTime(v) !== undefined) || values.every(v => numberOf(v) !== undefined))
  }
  const named = columns.find(c => X_NAMES.includes(c.toLowerCase()) && parses(c))
  if (named !== undefined) return named
  return columns.find(c => {
    const values = present(c)
    return values.length > 0 && values.every(v => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v.trim()) && parseTime(v) !== undefined)
  })
}

function isMissing(v: unknown): boolean {
  if (v === null || v === undefined) return true
  if (typeof v === 'number') return !Number.isFinite(v)
  return typeof v === 'string' && MISSING.has(v.trim().toLowerCase())
}

/** A finite number from a number or a numeric string; undefined otherwise. */
export function numberOf(v: unknown): number | undefined {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v === 'string' && /^\s*[-+]?(\d+(\.\d*)?|\.\d+)(e[-+]?\d+)?\s*$/i.test(v)) {
    const n = Number(v)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function valueOf(v: unknown, where: () => string): number | null {
  if (isMissing(v)) return null
  const n = numberOf(v)
  if (n === undefined) throw bad(`${where()} must be a number or null, got ${kindOf(v)}.`)
  return n
}

function labelOf(v: unknown): string {
  if (v === null || v === undefined || v === '') return '(empty)'
  return typeof v === 'string' ? v.trim() : String(v)
}

function nameOf(v: unknown, fallback: string): string {
  if (v === undefined || v === null) return fallback
  if (typeof v !== 'string') throw bad('a series name must be a string.')
  const name = stripName(v).trim()
  if (name === '') return fallback
  if (name.length > NAME_MAX) throw bad(`${fallback} has a name of ${name.length} characters; the limit is ${NAME_MAX}.`)
  return name
}

function unitOf(v: unknown, what: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || v.length > UNIT_MAX) throw bad(`${what} must be a string of at most ${UNIT_MAX} characters.`)
  return stripName(v).trim() || undefined
}

function titleOf(v: unknown, fallback: string): string {
  if (typeof v !== 'string') return fallback
  return stripName(v).trim().slice(0, TITLE_MAX) || fallback
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** Every message is cleaned: it may hold names from the data, and it reaches the model and maybe a terminal. */
function bad(message: string): ChartError {
  return new ChartError('bad-input', stripControls(message))
}

function tooLarge(message: string): ChartError {
  return new ChartError('too-large', stripControls(message))
}

// Character codes the scanners compare.
const TAB = 9
const LF = 10
const CR = 13
const SPACE = 32
const QUOTE = 34
const COMMA = 44
const DASH = 45
const COLON = 58
const SEMICOLON = 59
const OPEN_BRACKET = 91
const BACKSLASH = 92
const OPEN_BRACE = 123
const PIPE = 124
