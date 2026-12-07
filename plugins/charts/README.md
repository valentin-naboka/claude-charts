# charts

Reference for the `chart` tool. Install, usage and architecture are in the [repository README](../../README.md); the security model is in [SECURITY.md](../../SECURITY.md).

```text
/plugin install charts --marketplace valentin-naboka/claude-charts
```

The plugin adds the tool `mcp__charts__chart`, the command `/chart-stop`, and a short system prompt section that asks Claude to chart when a chart helps. The section is left out of `--bare` and `-p` sessions.

## Input

Pass exactly one of `series`, `file` or `live`.

| Field | Rules | Default |
| --- | --- | --- |
| `series` | 1 to 50 series, each `{ "name", "unit"?, "values": [...] }` (x is 1, 2, 3, ...) or `{ "name", "unit"?, "points": [[x, value], ...] }`, with up to 5,000 values. `null` is a gap. x is an ISO 8601 time, epoch seconds or ms, or a number. | |
| `file` | The absolute path of a `.csv`, `.tsv` or `.json` file of at most 4 MiB. | |
| `live` | See [Live charts](#live-charts). | |
| `x` | The x column of a file. | a time column, else the row number |
| `columns` | Up to 50 value columns of a file. | every numeric column |
| `split` | Up to 5 text columns whose values name the series (long format). | every text column |
| `style` | `braille`: up to 8 lines, terminal only. `sparklines`: up to 20 rows, each scaled to itself. | braille for up to 6 series of one unit, else sparklines |
| `title` | A few words; the chart adds the time range and the unit. Cut to 200 characters. | the file name, `Live chart` or `Chart` |
| `unit` | Up to 40 characters. A series may set its own. | |

Files:

- CSV and TSV need a header row. The delimiter is tab, comma or semicolon.
- JSON can be an array of row objects or of arrays, `{ "data": [...] }`, `{ "rows": [...] }`, an object of column arrays, a list of series, an object of objects, or an object of numbers.
- Markdown pipe tables are read too.
- A table is capped at 200,000 rows, 200 columns and 500,000 cells.
- A repeated column name is numbered (`v`, `v 2`).

Control and invisible characters are dropped from all drawn text.

## Live charts

`live` is `{ "queries": [...], "every"?, "minutes"?, "append"? }`.

| Field | Rules | Default |
| --- | --- | --- |
| `queries` | 1 to 4 queries, each with `tool` or `url`. | |
| `every` | Seconds between polls, 5 to 600. | 15 |
| `minutes` | How long to poll, 1 to 240. | 30 |
| `append` | Add each poll's points instead of replacing the chart. Use it for sources that answer only the current value. | `false` |

A query:

| Field | Rules |
| --- | --- |
| `tool` | An MCP tool, `mcp__<server>__<tool>`, that its server marks read-only. |
| `input` | With `tool`: its input, plain JSON of up to 16,000 characters. |
| `url` | Instead of `tool`: a public http or https URL of up to 2,048 characters. It is fetched with a GET with no headers and no redirects, a 20 s timeout and a 4 MiB cap. |
| `path` | For JSON: the dot path to the data, such as `data.items` or `0.price`. |
| `series` | Up to 8 computed series, `{ "name", "expr", "unit"? }`, where `expr` is arithmetic over the columns (`ready + unacked`). |
| `x`, `columns`, `split` | As for a file, applied to the result. |

In `url`, and in the strings of `input`, `{{now}}` and `{{now-15m}}` (units `s`, `m`, `h` and `d`) become the poll's time in RFC 3339 UTC.

A result is read as a markdown table, CSV, TSV or JSON. With `append`, a result with no time column takes the poll's time, and each series keeps at most 5,000 points.

At most 3 live charts run at once. Three failed polls in a row stop a chart. `/chart-stop` stops them all.

## Troubleshooting

Errors read `Chart not drawn (<kind>): <reason>`. The common ones:

| Message | Fix |
| --- | --- |
| `file must be an absolute path` | Pass the full path. |
| `<path> leads to <real>, which is outside the working directories` | The path is a link, or macOS `/tmp`, leading to a file outside the project. Call again with the real path. |
| `the table has more than 200000 rows`, `the limit is 500000 cells` | Aggregate: a coarser time bucket or fewer columns. |
| `no numeric column to chart` | Name the `columns`, or fix the data. |
| `url host ... A live chart fetches public URLs only.` | localhost and LAN hosts cannot be polled. |
| `url passes "<name>", which reads as a key or token` | Drop the parameter. A URL that needs a key cannot be polled. |
| `<tool> does not report this call as read-only` | The server does not mark the tool read-only, so it cannot be polled. |
| `your rule <rule> asks before <tool> runs` | An ask rule covers the query, and nobody can answer it between polls. |
| `it answers one row and no time` | Pass `"append": true`. |
| `it answered with a redirect` | Pass the URL it redirects to. |
| `3 live charts are running` | Run `/chart-stop`, or wait for one to end. |
| `a subagent cannot start a live chart` | Start it from the main conversation. |

A live chart's footnote says when it redraws next, why the last poll failed, and when or why it stopped.

Under an allow rule, a live chart, or a file `Read` would ask about, still asks a person. Where nobody can answer (`-p`), the chart is refused.

No chart under the row means the call failed, the values cannot be drawn, or the conversation was resumed: charts are kept for the session only. The plugin's own failures go to the debug log (`claude --debug`), each line starting with `charts`.
