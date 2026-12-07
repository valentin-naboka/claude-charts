import { describe, expect, test } from 'bun:test'
import {
  deriveTable,
  inlineChart,
  MAX_INLINE_POINTS,
  numberOf,
  parseDelimited,
  parseJsonAt,
  parseMarkdownTables,
  parseSeries,
  parseTableText,
  selectPath,
  stampTime,
  tableToChart,
  xColumnOf,
} from '../../lib/data'
import { compileExpr } from '../../lib/expr'
import type { Table } from '../../lib/data'
import { table } from './charts'

const badInput = expect.objectContaining({ kind: 'bad-input' })
const asTable = (text: string): Table => {
  const parsed = parseTableText(text)
  if (!('table' in parsed)) throw new Error('not a table')
  return parsed.table
}

describe('inline series', () => {
  test('plain values get x 1, 2, 3 on a number axis', () => {
    const { series, x } = parseSeries([{ name: 'signups', values: [5, 8, null, '13'] }])
    expect(x).toBe('number')
    expect(series[0]!.points).toEqual([[1, 5], [2, 8], [3, null], [4, 13]])
  })

  test('x detection: epoch ms, epoch seconds and ISO are time; small numbers are a number axis', () => {
    expect(parseSeries([{ name: 'a', points: [[1.7e12, 1], [1.7e12 + 60_000, 2]] }]).x).toBe('time')
    const secs = parseSeries([{ name: 'a', points: [[1_700_000_060, 2], [1_700_000_000, 1]] }])
    expect(secs.x).toBe('time')
    expect(secs.series[0]!.points).toEqual([[1_700_000_000_000, 1], [1_700_000_060_000, 2]])
    const iso = parseSeries([{ name: 'a', points: [['2026-12-01T10:00:00Z', 1], ['2026-12-01 11:00:00', 2]] }])
    expect(iso.x).toBe('time')
    expect(iso.series[0]!.points[1]![0]).toBe(Date.UTC(2026, 11, 1, 11))
    expect(parseSeries([{ name: 'a', points: [[0.5, 1], [1, 2], [250, 3]] }]).x).toBe('number')
    // 1e11 to 1e12 is neither epoch seconds nor ms: plain numbers.
    expect(parseSeries([{ name: 'a', points: [[2e11, 1], [3e11, 2]] }]).x).toBe('number')
  })

  test('a mix of times and plain numbers, or of values and points, is refused with a reason', () => {
    expect(() => parseSeries([{ name: 'a', points: [['2026-12-01T10:00:00Z', 1], [3, 2]] }])).toThrow(badInput)
    expect(() => parseSeries([{ name: 'a', values: [1] }, { name: 'b', points: [[1, 1]] }])).toThrow(/values for every series, or points/)
    expect(() => parseSeries([{ name: 'a', values: [1], points: [[1, 1]] }])).toThrow(/exactly one of values or points/)
    expect(() => parseSeries([{ name: 'a', values: ['x'] }])).toThrow(/must be a number or null/)
    expect(() => parseSeries([{ name: 'a', points: [[1]] }])).toThrow(/must be \[x, value\]/)
    expect(() => parseSeries([])).toThrow(badInput)
    expect(() => parseSeries([{ name: 'a', values: new Array(MAX_INLINE_POINTS + 1).fill(1) }])).toThrow(/pass file instead/)
  })

  test('names default, units are kept per series, titles and names are cleaned', () => {
    const data = inlineChart({ title: `Lat${String.fromCharCode(0)}ency`, unit: 'ms', series: [{ values: [1, 2] }, { name: 'b', unit: '%', values: [3, 4] }] })
    expect(data.title).toBe('Latency')
    expect(data.unit).toBe('ms')
    expect(data.series.map(s => [s.name, s.unit])).toEqual([['series 1', undefined], ['b', '%']])
    expect([data.from, data.to]).toEqual([1, 2])
  })

  test('times after 2100 and all-null data are refused', () => {
    expect(() => inlineChart({ series: [{ name: 'a', points: [[1.7e12, 1], [9e13, 2]] }] })).toThrow(/before 2100/)
    expect(() => inlineChart({ series: [{ name: 'a', values: [null, null] }] })).toThrow(expect.objectContaining({ kind: 'no-data' }))
  })
})

describe('tables', () => {
  test('CSV with a time column: every numeric column is a series', () => {
    const data = tableToChart(table('cpu.csv'), { title: 'cpu', unit: '%' })
    expect(data.x).toBe('time')
    expect(data.series.map(s => s.name)).toEqual(['iowait', 'softirq', 'system', 'user'])
    expect(data.series[3]!.points[0]).toEqual([Date.UTC(2026, 0, 15, 9, 2, 41), 22.75])
    expect(data.series[0]!.points).toHaveLength(9)
  })

  test('JSON rows, quoted CSV, TSV and semicolons parse alike', () => {
    expect(tableToChart(table('requests.json'), { title: 'r' }).series.map(s => s.name)).toEqual(['requests', 'errors'])
    const csv = asTable('time,"name, quoted",v\n2026-12-01T10:00:00Z,"a ""b""",1\n2026-12-01T10:01:00Z,"a ""b""",2\n')
    expect(csv.columns).toEqual(['time', 'name, quoted', 'v'])
    expect(csv.rows[0]!['name, quoted']).toBe('a "b"')
    expect(asTable('t\tv\n1\t2\n').rows).toEqual([{ t: '1', v: '2' }])
    expect(asTable('t;v\n1;2\n').rows).toEqual([{ t: '1', v: '2' }])
  })

  test('long format: a text column splits the series; several value columns add their name', () => {
    const long = asTable('time,host,rps\n2026-12-01T10:00:00Z,host-a,5\n2026-12-01T10:00:00Z,host-b,7\n2026-12-01T10:01:00Z,host-a,6\n')
    const one = tableToChart(long, { title: 't' })
    expect(one.series.map(s => s.name)).toEqual(['host-a', 'host-b'])
    expect(one.series[0]!.points).toHaveLength(2)
    const two = tableToChart(asTable('ts,host,a,b\n1700000000,x,1,2\n1700000060,x,3,4\n'), { title: 't' })
    expect(two.series.map(s => s.name)).toEqual(['x a', 'x b'])
    expect(two.x).toBe('time')
  })

  test('no x column: rows are numbered; a numeric x column named x or step-like is used when named', () => {
    const plain = tableToChart(asTable('a,b\n1,2\n3,4\n5,6\n'), { title: 't' })
    expect(plain.x).toBe('number')
    expect(plain.series[0]!.points).toEqual([[1, 1], [2, 3], [3, 5]])
    const named = tableToChart(asTable('x,loss\n10,0.9\n20,0.5\n'), { title: 't' })
    expect(named.series.map(s => s.name)).toEqual(['loss'])
    expect(named.series[0]!.points).toEqual([[10, 0.9], [20, 0.5]])
    const chosen = tableToChart(asTable('epoch,loss,acc\n1,0.9,0.1\n2,0.5,0.6\n'), { title: 't', x: 'epoch', columns: ['acc'] })
    expect(chosen.series.map(s => s.name)).toEqual(['acc'])
    expect(chosen.series[0]!.points).toEqual([[1, 0.1], [2, 0.6]])
  })

  test('empty and missing values are gaps; unknown or text columns are refused with the column list', () => {
    const gaps = tableToChart(asTable('time,v\n2026-12-01T10:00:00Z,1\n2026-12-01T10:01:00Z,\n2026-12-01T10:02:00Z,NaN\n2026-12-01T10:03:00Z,null\n'), { title: 't' })
    expect(gaps.series[0]!.points.map(p => p[1])).toEqual([1, null, null, null])
    const t = asTable('time,host,v\n2026-12-01T10:00:00Z,a,1\n')
    expect(() => tableToChart(t, { title: 't', x: 'nope' })).toThrow(/Columns: time, host, v/)
    expect(() => tableToChart(t, { title: 't', columns: ['host'] })).toThrow(/not numeric/)
    expect(() => tableToChart(asTable('name,kind\na,b\n'), { title: 't' })).toThrow(/no numeric column/)
  })

  test('JSON shapes: { data }, { rows, columns }, column arrays, header arrays and series', () => {
    expect(asTable('{"data":[{"t":1,"v":2}]}').rows).toEqual([{ t: 1, v: 2 }])
    expect(asTable('{"columns":["t","v"],"rows":[[1,2],[3,4]]}').rows).toEqual([{ t: 1, v: 2 }, { t: 3, v: 4 }])
    expect(asTable('{"columns":[{"name":"t"},{"name":"v"}],"rows":[[1,2]]}').rows).toEqual([{ t: 1, v: 2 }])
    expect(asTable('{"t":[1,2],"v":[3,4]}').rows).toEqual([{ t: 1, v: 3 }, { t: 2, v: 4 }])
    expect(asTable('[["t","v"],[1,2]]').rows).toEqual([{ t: 1, v: 2 }])
    expect(parseTableText('{"series":[{"name":"a","values":[1,2]}]}')).toEqual({ series: [{ name: 'a', values: [1, 2] }] })
    expect(parseTableText('[{"name":"a","points":[[1,2]]}]')).toHaveProperty('series')
    expect(() => parseTableText('{"t":[1,2],"v":[3]}')).toThrow(/same length/)
    expect(() => parseTableText('{nope')).toThrow(/starts like JSON/)
  })

  test('numberOf reads numbers and numeric strings only', () => {
    expect([numberOf('1.5e3'), numberOf(' -2 '), numberOf('+.5'), numberOf('1,000'), numberOf('12px'), numberOf(Infinity)]).toEqual([1500, -2, 0.5, undefined, undefined, undefined])
  })

  test('parseDelimited keeps a quoted newline inside its field and skips blank lines', () => {
    const t = parseDelimited('a,b\n"x\ny",1\n\n"z",2\n')
    expect(t.rows).toEqual([{ a: 'x\ny', b: '1' }, { a: 'z', b: '2' }])
  })
})

describe('JSON an API answers', () => {
  test('arrays with no header row name their columns by position', () => {
    const t = asTable('[[1733350000,47901.77,48664.1,48319.01,48140.69,12.5],[1733350060,1,2,3,4,5]]')
    expect(t.columns).toEqual(['0', '1', '2', '3', '4', '5'])
    expect(t.rows[0]).toMatchObject({ '0': 1733350000, '4': 48140.69 })
    // Strings that read as numbers or times are data, not a header.
    expect(asTable('[["2026-12-04T22:00:00Z","48000.5"]]').columns).toEqual(['0', '1'])
    expect(asTable('[["t","v"],[1,2]]').columns).toEqual(['t', 'v'])
    const chart = tableToChart(t, { title: 'c', x: '0', columns: ['4'] })
    expect(chart.x).toBe('time')
    expect(chart.series[0]!.points).toEqual([[1_733_350_000_000, 48140.69], [1_733_350_060_000, 4]])
  })

  test('an object of numbers is one row; text, booleans and nested values are left out', () => {
    const ticker = '{"ask":"48111.10","bid":"48110.77","price":"48110.77","trade_id":123,"time":"2026-12-04T22:34:44.134108065Z","symbol":"BTC-USD","open":true,"meta":{"a":1}}'
    const t = asTable(ticker)
    expect(t.columns).toEqual(['ask', 'bid', 'price', 'trade_id', 'time'])
    const chart = tableToChart(t, { title: 'c', columns: ['price'] })
    expect(chart.series).toEqual([{ name: 'price', points: [[Date.UTC(2026, 11, 4, 22, 34, 44, 134), 48110.77]] }])
    expect(() => parseTableText('{"status":"ok","up":true}')).toThrow(/an object of numbers/)
  })

  test('an object of objects is a row per key, which splits the series', () => {
    const t = asTable('{"bitcoin":{"usd":48110.77,"name":"Bitcoin"},"ethereum":{"usd":3012.5}}')
    expect(t.columns).toEqual(['key', 'usd'])
    expect(t.rows).toEqual([{ key: 'bitcoin', usd: 48110.77 }, { key: 'ethereum', usd: 3012.5 }])
    expect(tableToChart(t, { title: 'c' }).series.map(s => s.name)).toEqual(['bitcoin', 'ethereum'])
    expect(asTable('{"a":{"key":1}}').columns).toEqual(['key 2', 'key'])
  })

  test('path picks the data out of nested JSON, and names what is there when it misses', () => {
    const body = '{"data":{"result":[{"t":1733350000,"v":"5"}]},"status":"ok"}'
    const at = parseJsonAt(body, 'data.result')
    expect('table' in at && at.table.rows).toEqual([{ t: 1733350000, v: '5' }])
    expect(selectPath({ prices: [[1, 2], [3, 4]] }, 'prices.1.0')).toBe(3)
    expect(() => parseJsonAt(body, 'data.items')).toThrow('path "data.items" is not in the JSON. Keys there: result.')
    expect(() => selectPath({ a: [1] }, 'a.x')).toThrow('there is an array of 1 items there')
    expect(() => selectPath({ a: [1] }, 'a.3')).toThrow('the array there holds 1 items')
    expect(() => selectPath({ a: 5 }, 'a.b')).toThrow('there is a number there')
    expect(() => selectPath({}, 'constructor')).toThrow('is not in the JSON')
    expect(() => parseJsonAt('t,v\n1,2', 'a')).toThrow('this is not JSON')
  })

  test('stampTime gives a table with no x the poll time; a table with one keeps it', () => {
    const now = Date.UTC(2026, 11, 4, 22)
    const snap = stampTime({ columns: ['price'], rows: [{ price: '5' }] }, now)
    expect(snap.x).toBe('time')
    expect(snap.table.rows).toEqual([{ price: '5', time: now }])
    expect(stampTime({ columns: ['time', 'price'], rows: [{ time: 'n/a', price: 1 }] }, now).x).toBe('time 2')
    const timed = { columns: ['ts', 'v'], rows: [{ ts: 1_733_350_000, v: 1 }] }
    expect(stampTime(timed, now)).toEqual({ table: timed, x: 'ts' })
    expect(xColumnOf({ columns: ['v'], rows: [{ v: 1 }] })).toBeUndefined()
    expect(xColumnOf({ columns: ['v'], rows: [{ v: 1 }] }, 'v')).toBe('v')
  })
})

describe('markdown tables', () => {
  // As Netdata's MCP server answers: notes, a table of conditions, then the values.
  const NETDATA = [
    '**Metric data result**',
    '',
    '- **Context:** system.cpu',
    '- **Units:** percentage',
    '',
    '**Notable sustained conditions**',
    '',
    'dimension | from | to | note',
    '--- | --- | --- | ---',
    'user | 2026-12-04T20:35:18Z | 2026-12-04T20:39:03Z | above baseline',
    '',
    '**Metric values**',
    '',
    '',
    'time | iowait | softirq | system | user',
    '--- | --- | --- | --- | ---',
    '2026-12-04T20:35:18Z | 0.03 | 2.45 | 15.85 | 18.34',
    '2026-12-04T20:39:03Z | 0.03 | 2.70 | 17.52 | 19.07',
    '2026-12-04T20:42:48Z | 0.03 | 2.64 | 16.87 | 18.81',
    '',
  ].join('\n')

  test('the table with the most numeric cells is the one read', () => {
    const t = asTable(NETDATA)
    expect(t.columns).toEqual(['time', 'iowait', 'softirq', 'system', 'user'])
    expect(t.rows).toHaveLength(3)
    expect(t.rows[1]).toEqual({ time: '2026-12-04T20:39:03Z', iowait: '0.03', softirq: '2.70', system: '17.52', user: '19.07' })
    const chart = tableToChart(t, { title: 'cpu' })
    expect(chart.series.map(s => s.name)).toEqual(['iowait', 'softirq', 'system', 'user'])
    expect(chart.x).toBe('time')
  })

  test('pipes at the edges, escaped pipes, marks around cells and repeated names', () => {
    const tables = parseMarkdownTables(['| **host** | `p95` | p95 |', '|:---|---:|:---:|', '| a\\|b | 1 | 2 |', '| c | 3 | 4 |', 'not a row'].join('\n'))
    expect(tables).toHaveLength(1)
    expect(tables[0]!.columns).toEqual(['host', 'p95', 'p95 2'])
    expect(tables[0]!.rows).toEqual([
      { host: 'a|b', p95: '1', 'p95 2': '2' },
      { host: 'c', p95: '3', 'p95 2': '4' },
    ])
  })

  test('a pipe in prose, or a header without its --- row, is no table', () => {
    expect(parseMarkdownTables('a | b\nc | d')).toEqual([])
    expect(parseMarkdownTables('x | y\n--- | --- | ---\n1 | 2')).toEqual([])
    expect('table' in parseTableText('time,v\n2026-12-04T20:00:00Z,1')).toBe(true)
  })
})

describe('deriveTable', () => {
  const t: Table = {
    columns: ['time', 'host', 'used', 'free'],
    rows: [
      { time: '2026-12-04T20:00:00Z', host: 'host-a', used: '30', free: '70' },
      { time: '2026-12-04T20:00:00Z', host: 'host-b', used: '10', free: 'null' },
      { time: '2026-12-04T20:01:00Z', host: 'host-a', used: '35', free: '65' },
    ],
  }
  const pct = { name: 'used %', expr: compileExpr('100 * used / (used + free)') }

  test('computes per row, keeps x and the text columns, so long format still splits', () => {
    const d = deriveTable(t, [pct], { strict: true })
    expect(d.x).toBe('time')
    expect(d.table.columns).toEqual(['time', 'host', 'used %'])
    expect(d.table.rows.map(r => r['used %'])).toEqual([30, null, 35])
    const chart = tableToChart(d.table, { title: 'mem', x: d.x, columns: ['used %'] })
    expect(chart.series.map(s => [s.name, s.points.map(p => p[1])])).toEqual([
      ['host-a', [30, 35]],
      ['host-b', [null]],
    ])
  })

  test('strict refuses an unknown column, naming the columns; otherwise it is a gap', () => {
    const steal = { name: 'steal', expr: compileExpr('steal + used') }
    expect(() => deriveTable(t, [steal], { strict: true })).toThrow('expr "steal + used" names "steal", which is not a column. Columns: time, host, used, free.')
    expect(deriveTable(t, [steal], { strict: false }).table.rows.map(r => r.steal)).toEqual([null, null, null])
    // An all-gap series is drawn as gaps beside the others, not refused.
    const both = deriveTable(t, [pct, steal], { strict: false })
    const chart = tableToChart(both.table, { title: 'mem', x: both.x, columns: ['used %', 'steal'], split: [] })
    expect(chart.series.map(s => s.name)).toEqual(['used %', 'steal'])
  })

  test('a series named like the x column, or an x that is no column, is refused', () => {
    expect(() => deriveTable(t, [{ name: 'time', expr: compileExpr('used') }], { strict: true })).toThrow(badInput)
    expect(() => deriveTable(t, [pct], { strict: true, x: 'when' })).toThrow(/x "when" is not a column/)
    expect(() => deriveTable({ columns: ['a'], rows: [] }, [pct], { strict: false })).toThrow(expect.objectContaining({ kind: 'no-data' }))
  })
})
