// How a table's columns become series: a repeated name is numbered, so every
// column stays, and a name that cleans to nothing is named by its place.
import { describe, expect, test } from 'bun:test'
import { parseTableText, tableToChart } from '../../lib/data'
import type { ChartData } from '../../lib/types'

const T0 = Date.UTC(2026, 11, 2, 10)

function chart(text: string): ChartData {
  const parsed = parseTableText(text)
  if (!('table' in parsed)) throw new Error('expected a table')
  return tableToChart(parsed.table, { title: 't' })
}

describe('a repeated column name', () => {
  test('is numbered, as in a markdown table: every column stays, under a name of its own', () => {
    const csv = chart('time,v,v\n2026-12-02T10:00:00Z,1,2\n2026-12-02T10:01:00Z,3,4\n')
    expect(csv.series).toEqual([
      { name: 'v', points: [[T0, 1], [T0 + 60_000, 3]] },
      { name: 'v 2', points: [[T0, 2], [T0 + 60_000, 4]] },
    ])
    const tsv = chart('time\tv\tv\n2026-12-02T10:00:00Z\t1\t2\n2026-12-02T10:01:00Z\t3\t4\n')
    expect(tsv.series).toEqual(csv.series)
    // A JSON header row, and arrays under a columns list, the same.
    const json = chart(JSON.stringify([['time', 'v', 'v'], ['2026-12-02T10:00:00Z', 1, 2], ['2026-12-02T10:01:00Z', 3, 4]]))
    expect(json.series).toEqual(csv.series)
    const listed = chart(JSON.stringify({ columns: ['time', 'v', 'v'], rows: [['2026-12-02T10:00:00Z', 1, 2], ['2026-12-02T10:01:00Z', 3, 4]] }))
    expect(listed.series).toEqual(csv.series)
    // A number past every name taken: v 2 is a column of its own here, so the repeat is v 3.
    expect(chart('time,v,v 2,v\n2026-12-02T10:00:00Z,1,2,3\n').series.map(s => s.name)).toEqual(['v', 'v 2', 'v 3'])
    // The same when the header names v 2 after the repeat: a repeat never takes a name the header holds.
    const later = 'time,v,v,v 2\n2026-12-02T10:00:00Z,1,2,3\n'
    expect(chart(later).series).toEqual([
      { name: 'v', points: [[T0, 1]] },
      { name: 'v 3', points: [[T0, 2]] },
      { name: 'v 2', points: [[T0, 3]] },
    ])
    const parsed = parseTableText(later)
    if (!('table' in parsed)) throw new Error('expected a table')
    expect(tableToChart(parsed.table, { title: 't', columns: ['v 2'] }).series).toEqual([{ name: 'v 2', points: [[T0, 3]] }])
    // Two text columns of one name both label the rows.
    const long = chart('host,host,v\na,b,1\nc,d,2\n')
    expect(long.series).toEqual([{ name: 'a / b', points: [[1, 1]] }, { name: 'c / d', points: [[2, 2]] }])
  })
})

describe('column names that clean to the same name', () => {
  test('are numbered as drawn, so no two series share a name', () => {
    const zeroWidth = String.fromCharCode(0x200b)
    const rows = [1, 2].map(x => ({ x, v: x * 5, [`v${zeroWidth}`]: x * 6 }))
    const data = chart(JSON.stringify(rows))
    expect(data.series).toEqual([
      { name: 'v', points: [[1, 5], [2, 10]] },
      { name: 'v 2', points: [[1, 6], [2, 12]] },
    ])
    // Split by a label, each label's series the same.
    const split = chart(JSON.stringify(rows.map(r => ({ ...r, host: 'a' }))))
    expect(split.series.map(s => s.name)).toEqual(['a v', 'a v 2'])
  })
})

describe('a column name that cleans to nothing', () => {
  test('names its series by place', () => {
    const zeroWidth = String.fromCharCode(0x200b)
    const rows = [1, 2].map(x => ({ x, '': x * 5, [zeroWidth]: x * 6 }))
    const data = chart(JSON.stringify(rows))
    expect(data.series.map(s => s.name)).toEqual(['series 1', 'series 2'])
    expect(data.series.map(s => s.points)).toEqual([[[1, 5], [2, 10]], [[1, 6], [2, 12]]])
  })
})
