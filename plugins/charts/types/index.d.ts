// The $.state contract of charts: one chart per call of the `chart` tool,
// keyed by the call's tool_use_id, the live charts still polling, and an
// appending live chart's points, keyed like its chart. The tool's run writes
// a chart; the call's ToolUse row reads it to draw; a live chart's timer
// writes it again on every poll. Nothing is kept past the session.

/** One sample: x (epoch ms, or a plain number when the chart's `x` is `number`) and a value, or null for a gap. */
export type StoredPoint = readonly [number, number | null]

export type StoredSeries = {
  readonly name: string
  readonly points: readonly StoredPoint[]
  /** Palette slot (0 to 7), pinned when some series were left out. */
  readonly slot?: number
  /** This series' own unit, when it has one. */
  readonly unit?: string
}

/** Where a live chart stands: polling until `until`, ended there, or stopped early at `at` for `reason`. */
export type StoredLive = {
  readonly state: 'on' | 'ended' | 'stopped'
  /** Seconds between polls. */
  readonly every: number
  /** Epoch ms the polling ends. */
  readonly until: number
  /** Epoch ms it ended or stopped. */
  readonly at?: number
  /** Why it stopped, or while it polls why the last poll failed: one line, controls dropped, at most 300 characters. */
  readonly reason?: string
}

/** A chart as its row draws it: the lib's ChartData, compacted for drawing. */
export type StoredChart = {
  readonly style: 'braille' | 'sparklines'
  readonly title: string
  readonly unit?: string
  readonly x: 'time' | 'number'
  /** At most 8 series for braille or 20 for sparklines (the largest by average), each min-max downsampled. */
  readonly series: readonly StoredSeries[]
  /** The window, in x units. */
  readonly from: number
  readonly to: number
  readonly note?: string
  /** Series the data held that are not stored or drawn. */
  readonly hidden: number
  /** Present on a live chart. */
  readonly live?: StoredLive
}

/** One derived series of a live query: arithmetic over the result's columns. */
export type LiveSeriesSpec = {
  readonly name: string
  readonly expr: string
  readonly unit?: string
}

/** How a live query's result is read: series computed per row, or its x, value and split columns. */
export type LiveRead = {
  readonly series?: readonly LiveSeriesSpec[]
  readonly x?: string
  readonly columns?: readonly string[]
  readonly split?: readonly string[]
  /** A dot path to the data in a JSON result, such as `data.items` or `0.price`. */
  readonly path?: string
}

/** One query a live chart re-runs: an MCP tool and its input, or a URL fetched with a plain GET; and how to read its result. */
export type LiveQuery = LiveRead &
  (
    | { readonly tool: string; readonly input: { readonly [key: string]: unknown }; readonly url?: undefined }
    | { readonly url: string; readonly tool?: undefined; readonly input?: undefined }
  )

/** What a live chart re-runs, how often (seconds) and for how long (minutes). */
export type LiveSpec = {
  readonly queries: readonly LiveQuery[]
  readonly every: number
  readonly minutes: number
  /** Keep earlier polls' points: each poll adds its own (at the poll's time where the result has no time) instead of replacing the chart. */
  readonly append?: boolean
}

/** An appending live chart's points from every poll so far, raw (compacted only to draw), each series' oldest dropped past its cap. */
export type LiveBuffer = {
  readonly x: 'time' | 'number'
  readonly series: readonly { readonly name: string; readonly unit?: string; readonly points: readonly StoredPoint[] }[]
}

/** A live chart still polling: kept so a hot reload can start its timer again. */
export type LiveEntry = {
  /** The tool_use_id of the call that drew it. */
  readonly id: string
  readonly spec: LiveSpec
  readonly until: number
  readonly title: string
  readonly unit?: string
  readonly style?: 'braille' | 'sparklines'
  /**
   * The query tools the first poll found held read-only. That poll runs inside
   * the chart's call, where the engine says so; a timer's poll learns only the
   * session's verdict, and an MCP tool's word is its server's, per tool.
   */
  readonly readOnlyTools: readonly string[]
}

declare module 'claude-code' {
  interface PluginState {
    charts: {
      charts: StateFamily<Shaped<StoredChart | null>>
      live: Shaped<LiveEntry[]>
      buffers: StateFamily<Shaped<LiveBuffer | null>>
    }
  }
}
