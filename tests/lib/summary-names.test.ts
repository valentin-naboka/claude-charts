// The summary says when series names come from the data: a source may write a name meant for the model.
import { describe, expect, test } from 'bun:test'
import { inlineChart, parseJsonAt, parseTableText, tableToChart } from '../../lib/data'
import { summarize } from '../../lib/summary'
import type { ChartData } from '../../lib/types'

const MARK = 'Series names come from the data.'
const CSV = 'time,host,p95\n2026-12-02T10:00:00Z,web,12\n2026-12-02T10:01:00Z,web,14\n'

function fromText(text: string, opts: { columns?: string[]; split?: string[] } = {}): ChartData {
  const parsed = parseTableText(text)
  return 'table' in parsed ? tableToChart(parsed.table, { title: 't', ...opts }) : inlineChart({ title: 't', series: parsed.series })
}

describe('which charts carry data-named series', () => {
  test('a table names its series after its columns or its cells', () => {
    expect(fromText(CSV).namesFromData).toBe(true)
    expect(fromText('time,p95\n2026-12-02T10:00:00Z,12\n').namesFromData).toBe(true)
    // The model named the value column, and no text column splits it.
    expect(fromText('time,p95\n2026-12-02T10:00:00Z,12\n', { columns: ['p95'] }).namesFromData).toBeUndefined()
    // A text column still splits the model's column into series named by cells.
    expect(fromText(CSV, { columns: ['p95'] }).namesFromData).toBe(true)
  })

  test('series the model passes are its own; series read from JSON are the data\'s', () => {
    expect(inlineChart({ series: [{ name: 'p95', values: [1, 2] }] }).namesFromData).toBeUndefined()
    expect(fromText('{"series":[{"name":"p95","values":[1,2]}]}').namesFromData).toBe(true)
    expect(fromText('[{"name":"p95","points":[[1,1],[2,2]]}]').namesFromData).toBe(true)
    const nested = parseJsonAt('{"data":{"series":[{"name":"p95","values":[1,2]}]}}', 'data')
    expect('series' in nested && inlineChart({ series: nested.series }).namesFromData).toBe(true)
  })
})

describe('the summary line', () => {
  test('stands once, after the header and before the series', () => {
    const lines = summarize(fromText(CSV), { offsetMin: 0, markDataNames: true }).split('\n')
    expect(lines[0]).toStartWith('t, 10:00-10:01 local (UTC+00:00), 2 points per series.')
    expect(lines[1]).toBe(MARK)
    expect(lines[2]).toStartWith('web: min 12')
    expect(lines.filter(l => l === MARK)).toHaveLength(1)
  })

  test('is absent for the model\'s own names, and for a chart with no series', () => {
    expect(summarize(inlineChart({ series: [{ name: 'p95', values: [1, 2] }] }), { markDataNames: true })).not.toContain(MARK)
    expect(summarize({ title: 'x', series: [], from: 0, to: 1, namesFromData: true }, { markDataNames: true })).not.toContain(MARK)
  })

  test('is printed only where the caller asks for it, so the lib\'s default text is as before', () => {
    expect(summarize(fromText(CSV), { offsetMin: 0 })).not.toContain(MARK)
  })
})
