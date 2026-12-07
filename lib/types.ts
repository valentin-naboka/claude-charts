// Shared data shapes: series over an x axis that is time (epoch ms) or plain
// numbers, and one error type whose `kind` says what went wrong. Plain data
// only, so a ChartData survives a trip through $.state. A ChartError stored
// in state loses its prototype, so test errors with isChartError, never
// instanceof.

/** One sample: x (epoch ms, or a plain number when the chart's `x` is `number`) and a value, or null for a gap. */
export type Point = readonly [t: number, v: number | null]

/** What a chart's x values are: epoch ms (labelled as clock times) or plain numbers (labelled as numbers). */
export type XKind = 'time' | 'number'

/**
 * A named line. `slot` pins its palette color (0 to 7), so a series keeps its
 * color when other series are filtered out (topSeries sets it).
 */
export type Series = {
  readonly name: string
  readonly points: readonly Point[]
  readonly slot?: number
  /** This series' own unit, for sparkline rows and summaries. The braille axis uses the chart's `unit`. */
  readonly unit?: string
}

/** What every parser returns and every renderer draws. `from` and `to` are the window, in x units. */
export type ChartData = {
  readonly title: string
  readonly unit?: string
  /** Default `time`. */
  readonly x?: XKind
  readonly series: readonly Series[]
  readonly from: number
  readonly to: number
  readonly note?: string
  readonly truncated?: boolean
  /** The series names come from the data (column names, keys or cells), not from the model's input, so the summary says so: a source may write a name meant for the model. */
  readonly namesFromData?: boolean
}

export type ChartErrorKind = 'no-data' | 'too-large' | 'bad-input' | 'read-error' | 'internal'

export const CHART_ERROR_KINDS: readonly ChartErrorKind[] = ['no-data', 'too-large', 'bad-input', 'read-error', 'internal']

export class ChartError extends Error {
  readonly kind: ChartErrorKind
  constructor(kind: ChartErrorKind, message: string) {
    super(message)
    this.name = 'ChartError'
    this.kind = kind
  }
}

/** True for a ChartError, or anything shaped like one (a copy read back from $.state). */
export function isChartError(value: unknown): value is { readonly kind: ChartErrorKind; readonly message: string } {
  if (typeof value !== 'object' || value === null) return false
  const v = value as { kind?: unknown; message?: unknown }
  return typeof v.message === 'string' && CHART_ERROR_KINDS.includes(v.kind as ChartErrorKind)
}

/** Any thrown value as a ChartError: a ChartError (or its shape) keeps its kind, anything else is `internal`. */
export function toChartError(value: unknown): ChartError {
  if (value instanceof ChartError) return value
  if (isChartError(value)) return new ChartError(value.kind, value.message)
  return new ChartError('internal', describeError(value))
}

/** One line for a Text: never throws, never empty. */
export function describeError(value: unknown): string {
  let text = ''
  if (typeof value === 'string') text = value
  else if (typeof value === 'object' && value !== null && typeof (value as { message?: unknown }).message === 'string') {
    text = (value as { message: string }).message
  } else if (value !== undefined && value !== null) text = String(value)
  const line = text.split('\n').map(s => s.trim()).find(s => s.length > 0) ?? ''
  if (line === '') return 'unknown error'
  return line.length > 300 ? line.slice(0, 299) + '.' : line
}
