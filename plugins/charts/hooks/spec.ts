// What the model reads about the `chart` tool: its name, description and
// input schema, and the system prompt section that has it chart unasked.
// The data comes inline (`series`), from a file the model names (`file`), or
// from MCP queries or URLs the chart re-runs on a timer (`live`); nothing
// here knows a data source.
import { MAX_INLINE_POINTS, MAX_INPUT_SERIES, NAME_MAX, TITLE_MAX, UNIT_MAX } from './lib/data'
import { EXPR_MAX } from './lib/expr'

/** The short name passed to $.tool.register. */
export const TOOL_NAME = 'chart'
/** The full name the model calls, and the name `tool.run` and the ToolUse row carry. */
export const TOOL = 'mcp__charts__chart'

export const STYLES = ['braille', 'sparklines'] as const
export type Style = (typeof STYLES)[number]

/** Lines one braille chart draws, and rows one sparkline chart draws; the rest are counted. */
export const BRAILLE_MAX_SERIES = 8
export const SPARK_MAX_ROWS = 20
/** Without `style`: braille for up to this many series sharing one unit, else sparklines. */
export const AUTO_BRAILLE_MAX = 6

export const PATH_MAX = 4096
export const COLUMN_MAX = 200
export const COLUMNS_MAX = 50
export const SPLIT_MAX = 5

/** Live charts: seconds between polls, minutes of polling, queries and derived series per chart, and charts at once. */
export const LIVE_EVERY_MIN = 5
export const LIVE_EVERY_MAX = 600
export const LIVE_EVERY_DEFAULT = 15
export const LIVE_MINUTES_MAX = 240
export const LIVE_MINUTES_DEFAULT = 30
export const LIVE_QUERIES_MAX = 4
export const LIVE_SERIES_MAX = 8
/** A query's input, as JSON, in characters. */
export const LIVE_INPUT_MAX = 16_000
/** A query's MCP tool name, URL and JSON path, in characters. */
export const MCP_TOOL_MAX = 200
export const URL_MAX = 2048
export const JSON_PATH_MAX = 200
/** How long one GET of a URL query may take, redirects not followed. */
export const LIVE_FETCH_TIMEOUT_MS = 20_000
export const LIVE_CHARTS_MAX = 3
/** Polls in a row that may fail before a live chart stops. */
export const LIVE_FAILURES_MAX = 3
/** The slash command that stops every live chart. */
export const STOP_COMMAND = 'chart-stop'

export const TOOL_DESCRIPTION = [
  'Draws numbers for the person under this call: a braille line chart, or sparkline rows (one per series). You get back a short summary (min, avg, max, last per series); the person sees the chart.',
  'Use it, also unasked, when numbers you are about to report have a shape worth seeing: a metric over time, a trend or spike, a before and after, many metrics side by side. Not for a handful of numbers, and not for categories (it draws no bars).',
  'Pass one of:',
  `- series: [{"name":"p95","unit":"ms","values":[12,15,null,14]}] (x is 1, 2, 3, ...) or [{"name":"p95","points":[[x, value], ...]}], x an ISO 8601 time, epoch seconds, epoch ms or any number. null is a gap. Up to ${MAX_INPUT_SERIES} series of ${MAX_INLINE_POINTS} values.`,
  '- file: the absolute path of a CSV, TSV or JSON file of at most 4 MiB, such as query output you saved. A time column (time, ts, date) is x, numeric columns are series, a text column (host) splits them; `x`, `columns` and `split` name columns to override that.',
  '- live: only when the person asks for a live or realtime chart. It re-runs read-only MCP queries, or GETs public URLs (private, loopback, link-local and local hosts in the URL are refused, not a public name resolving to one), on a timer and redraws in place; see its schema.',
  `style: braille draws up to ${BRAILLE_MAX_SERIES} lines on one axis; sparklines draws up to ${SPARK_MAX_ROWS} rows, each scaled to itself, for many metrics or mixed units. Default: braille for up to ${AUTO_BRAILLE_MAX} series of one unit, else sparklines.`,
  'title: a few words, without the time range or unit (the chart adds them).',
].join('\n')

export const INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    title: { type: 'string', maxLength: TITLE_MAX, description: 'Chart title, a few words, without the time range or unit (the chart adds them). Default: the file name, or Chart.' },
    unit: { type: 'string', maxLength: UNIT_MAX, description: 'Unit of the values, such as ms, %, req/s. A series may set its own.' },
    style: { type: 'string', enum: [...STYLES], description: `braille or sparklines. Default: braille for up to ${AUTO_BRAILLE_MAX} series of one unit, else sparklines.` },
    series: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_INPUT_SERIES,
      description: 'Inline data: each series has values (x is 1, 2, 3, ...) or points ([x, value] pairs). Not with file or live.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string', maxLength: NAME_MAX },
          unit: { type: 'string', maxLength: UNIT_MAX },
          values: { type: 'array', maxItems: MAX_INLINE_POINTS, items: { type: ['number', 'string', 'null'] } },
          points: {
            type: 'array',
            maxItems: MAX_INLINE_POINTS,
            items: { type: 'array', minItems: 2, maxItems: 2, items: { type: ['number', 'string', 'null'] } },
          },
        },
        additionalProperties: false,
      },
    },
    file: { type: 'string', maxLength: PATH_MAX, description: 'Absolute path of a CSV, TSV or JSON file, at most 4 MiB. Not with series or live.' },
    x: { type: 'string', maxLength: COLUMN_MAX, description: 'file: the x column. Default: a time column, else the row number.' },
    columns: {
      type: 'array',
      maxItems: COLUMNS_MAX,
      items: { type: 'string', maxLength: COLUMN_MAX },
      description: 'file: the value columns to chart. Default: every numeric column.',
    },
    split: {
      type: 'array',
      maxItems: SPLIT_MAX,
      items: { type: 'string', maxLength: COLUMN_MAX },
      description: 'file: text columns whose values name the series (long format). Default: every text column.',
    },
    live: {
      type: 'object',
      description: `Only when the person asks for a live or realtime chart. The chart re-runs these queries every \`every\` seconds for \`minutes\` minutes and redraws in place; you get the first poll's summary and nothing after. A query is refused where this session denies it, where a rule, a hook, a setting or the organization asks before it, or where its MCP tool does not report the call as read-only; a WebFetch rule that denies or asks for a url's host refuses it too. Not with series or file. At most ${LIVE_CHARTS_MAX} live charts at once; /${STOP_COMMAND} stops them.`,
      properties: {
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: LIVE_QUERIES_MAX,
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', maxLength: MCP_TOOL_MAX, description: 'The MCP tool to re-run: mcp__<server>__<tool>. Not with url.' },
              input: {
                type: 'object',
                description: 'Its input, sent on every poll. In a string, {{now}} or {{now-1h}} (s, m, h, d) becomes the poll time in RFC 3339 UTC, so a time window slides.',
              },
              url: {
                type: 'string',
                maxLength: URL_MAX,
                description: 'Instead of tool: an http or https URL fetched with a plain GET (no headers, no body, no redirect followed), such as a public JSON or CSV API. Public hosts only: an address written as private, loopback or link-local, and a local name (localhost, .local, .internal, .lan, .corp), are refused; a public name that resolves to such an address is not caught. No key or token in it. {{now}} placeholders work as in input.',
              },
              path: {
                type: 'string',
                maxLength: JSON_PATH_MAX,
                description: 'For a JSON result: the dot path to the data, such as data.items or 0.price. Default: the whole result.',
              },
              series: {
                type: 'array',
                minItems: 1,
                maxItems: LIVE_SERIES_MAX,
                description: "Series computed per row of the result's table. Default: every numeric column.",
                items: {
                  type: 'object',
                  properties: {
                    name: { type: 'string', maxLength: NAME_MAX },
                    expr: {
                      type: 'string',
                      maxLength: EXPR_MAX,
                      description: 'Arithmetic over column names: + - * / and parentheses; `quote` a name with spaces or dashes. Example: 100 * used / (used + free).',
                    },
                    unit: { type: 'string', maxLength: UNIT_MAX },
                  },
                  required: ['name', 'expr'],
                  additionalProperties: false,
                },
              },
              x: { type: 'string', maxLength: COLUMN_MAX, description: 'The x column of the result. Default: a time column; with append and none, the poll time.' },
              columns: { type: 'array', maxItems: COLUMNS_MAX, items: { type: 'string', maxLength: COLUMN_MAX } },
              split: { type: 'array', maxItems: SPLIT_MAX, items: { type: 'string', maxLength: COLUMN_MAX } },
            },
            additionalProperties: false,
          },
        },
        every: { type: 'number', minimum: LIVE_EVERY_MIN, maximum: LIVE_EVERY_MAX, description: `Seconds between polls. Default ${LIVE_EVERY_DEFAULT}.` },
        minutes: { type: 'number', minimum: 1, maximum: LIVE_MINUTES_MAX, description: `Minutes to keep polling. Default ${LIVE_MINUTES_DEFAULT}.` },
        append: {
          type: 'boolean',
          description: "Keep every poll's points: each poll adds its own, at the poll time where the result has no time column. For a source that answers only the current value, such as a price or a counter. Default false: each poll replaces the chart.",
        },
      },
      required: ['queries'],
      additionalProperties: false,
    },
  },
  additionalProperties: false,
}

/** The system prompt section that has the model chart when a chart helps, unasked. */
export const PROMPT_SECTION_ID = 'charts:nudge'
export const PROMPT_SECTION = [
  '# Charts',
  `The ${TOOL} tool draws a braille line chart or sparkline rows for the person, under its call. Call it without being asked when you are about to show the person numbers whose shape matters: a metric over time, a trend or spike, a before and after, many metrics side by side. Pass values you already have as series; for query output or a long result, write a CSV or JSON file under the working directory and pass its absolute path as file.`,
  'Skip it for a handful of numbers, for categories, and when the person wants text only. After the chart, say in a sentence or two what it shows; do not list the numbers it draws. Use its live option only when the person asks for a live or realtime chart.',
].join('\n')
