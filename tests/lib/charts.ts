// ChartData built from the fixtures (plain rows JSON and CSV, read with the
// generic table parser), shared by the renderer tests.
import { parseTableText, tableToChart } from '../../lib/data'
import type { Table } from '../../lib/data'
import type { ChartData, Point, Series } from '../../lib/types'
import { fixture } from './helpers'

/** The window the requests chart spans, a little wider than its 28 rows. */
export const RM_FROM = Date.UTC(2026, 0, 15, 9, 0, 5)
export const RM_TO = Date.UTC(2026, 0, 15, 9, 30, 5)

export function table(name: string): Table {
  const parsed = parseTableText(fixture(name))
  if (!('table' in parsed)) throw new Error(`${name} is not a table`)
  return parsed.table
}

/** Requests and errors per minute, 28 rows. */
export function requestsChart(): ChartData {
  return { ...tableToChart(table('requests.json'), { title: 'Requests per minute' }), from: RM_FROM, to: RM_TO }
}

/** Host CPU by state (iowait, softirq, system, user), 9 rows. */
export function cpuChart(): ChartData {
  return tableToChart(table('cpu.csv'), { title: 'CPU', unit: 'percentage' })
}

/** The CPU states summed into one `cpu` series. */
export function cpuTotalChart(): ChartData {
  const cpu = cpuChart()
  const first = cpu.series[0]!
  const points = first.points.map(([t], i): Point => {
    const values = cpu.series.map(s => s.points[i]?.[1]).filter((v): v is number => typeof v === 'number')
    return [t, values.length > 0 ? Math.round(values.reduce((a, b) => a + b, 0) * 100) / 100 : null]
  })
  return { ...cpu, title: 'CPU total', series: [{ name: 'cpu', points }] }
}

/** `count` series of `points` points over an hour, deterministic, with long names. */
export function bigChart(count: number, points: number, nameLength = 60): ChartData {
  const from = Date.UTC(2026, 11, 2, 22, 0)
  const step = 3_600_000 / points
  const series: Series[] = Array.from({ length: count }, (_, s) => ({
    name: `series-${s}-`.padEnd(nameLength, 'x'),
    points: Array.from({ length: points }, (_, i): Point => [from + i * step, i % 97 === 50 ? null : 100 * s + 50 * Math.sin(i / 40 + s) + (i % 13)]),
  }))
  return { title: 'Big', unit: 'requests/s', series, from, to: from + 3_600_000 }
}
