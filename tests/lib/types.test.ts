import { describe, expect, test } from 'bun:test'
import { CHART_ERROR_KINDS, ChartError, describeError, isChartError, toChartError } from '../../lib/types'

describe('ChartError', () => {
  test('kind and shape survive a copy through state', () => {
    const e = new ChartError('too-large', 'two nodes')
    expect(e).toBeInstanceOf(Error)
    expect(isChartError(e)).toBe(true)
    const copy = JSON.parse(JSON.stringify({ kind: e.kind, message: e.message }))
    expect(isChartError(copy)).toBe(true)
    expect(toChartError(copy)).toMatchObject({ kind: 'too-large', message: 'two nodes' })
    expect(isChartError({ kind: 'nope', message: 'x' })).toBe(false)
    expect(CHART_ERROR_KINDS.length).toBe(5)
  })

  test('anything else becomes internal with one readable line', () => {
    expect(toChartError(new Error('boom\n  at x'))).toMatchObject({ kind: 'internal', message: 'boom' })
    expect(describeError(undefined)).toBe('unknown error')
    expect(describeError('\n\n  first  \nsecond')).toBe('first')
    expect(describeError(42)).toBe('42')
    expect(describeError('x'.repeat(400)).length).toBe(300)
  })
})
