# claude-charts

A Claude Code mod that gives Claude a `chart` tool. Claude passes it numbers, a CSV, TSV or JSON file, or queries to re-run on a timer. The chart is drawn under the tool's row: a braille line chart in the terminal, sparkline rows elsewhere. Claude gets a short text summary back, not the drawing.

https://github.com/user-attachments/assets/96b7d5c8-a4b9-4317-980d-fd275dc16881

```text
API latency (ms), 09:00-10:00
━ p50 39 ms  ━ p95 120 ms
300 ┤
    │
    │                                         ⡀
200 ┤                                        ⡜⠈⠑⠢⡀
    │                                      ⢀⠜    ⠱⡀
    │   ⣀⠤⠤⠤⢄⡠⠒⠢⣀⣀⠤⠤⡀⣀⣀⡀⢀⡀             ⣀⠤⣀⣀⠎      ⠱⣀⠤⠤⠤⢄⢀⣀⣀  ⣀         ⣀
100 ┤⠉⠉⠉            ⠈  ⠈⠁⠈⠉⠉⠒⠒⠉⠒⠒⠒⠊⠑⠊⠉⠉                 ⠁  ⠉⠉ ⠑⠒⠢⠔⠒⠊⠉⠉⠉
    │                                       ⢀⠔⠒⠢⠤⣀
    │⠊⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠒⠊⠁     ⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠉⠒⠒⠒
  0 ┤
   09:00           09:15            09:30            09:45         10:00
```

Sparkline rows, for many series or mixed units:

```text
API latency (ms), 09:00-10:00
p50 ▂▃▃▃▃▃▃▃▃▃▃▂▃▃▃▃▂▂▂▁▁▂▂▁▁▂▃▆█▇▆▃▃▃▃▃▃▃▃▃▃▃▃▂▂▂  39 ms  35 to 68 ms
p95 ▂▂▂▃▃▂▃▂▂▃▂▂▂▂▂▂▁▂▁▁▂▁▂▂▃▂▃▆█▇▅▃▂▃▃▂▂▂▂▂▁▁▁▂▂▂ 120 ms  100 to 218 ms
```

What Claude reads back:

```text
Drawn for the person: a braille chart of 2 series.
API latency (ms), 09:00-10:00 local (UTC+00:00), 61 points per series.
p50: min 35, avg 44.6, max 68 at 09:37, last 39
p95: min 100, avg 125, max 218 at 09:37, last 120
```

## Install

Needs Claude Code 2.1.337 or newer. In a session:

```text
/plugin install charts --marketplace valentin-naboka/claude-charts
```

Answer `y` to add the marketplace, then pick a scope. From a shell: `claude plugin install charts --marketplace valentin-naboka/claude-charts`.

To update, run these, then `/reload-plugins` in a running session:

```sh
claude plugin marketplace update claude-charts
claude plugin update charts@claude-charts
```

To uninstall: `claude plugin uninstall charts@claude-charts`. To try it without installing: `claude --plugin-dir <clone>/plugins/charts`.

## Usage

Ask in plain words:

- "Chart load.csv, one line per host."
- "Show the BTC price live for the next 10 minutes."
- "A realtime chart of queue depth for half an hour." (This needs an MCP server that serves the metric.)

Claude also charts unasked when numbers it reports have a shape worth seeing. `/chart-stop` stops live charts.

The tool takes exactly one source. Every field is in the [tool reference](plugins/charts/README.md).

Inline numbers:

```json
{
  "title": "API latency",
  "unit": "ms",
  "series": [
    { "name": "p50", "values": [41, 43, 40, 47] },
    { "name": "p95", "values": [118, 121, 160, 125] }
  ]
}
```

A file, by absolute path. A time column is x, numeric columns are series, and a text column splits them:

```json
{ "file": "/home/me/project/load.csv", "columns": ["rps"], "split": ["host"] }
```

A live MCP query. The tool must be one its server marks read-only. `{{now-1h}}` and `{{now}}` are filled in on each poll, so the window slides:

```json
{
  "live": {
    "every": 15,
    "minutes": 30,
    "queries": [
      {
        "tool": "mcp__metrics__query",
        "input": { "query": "queue_depth", "from": "{{now-1h}}", "to": "{{now}}" }
      }
    ]
  }
}
```

A live URL. `append` keeps a point per poll, for sources that answer only the current value:

```json
{
  "title": "BTC-USD",
  "unit": "USD",
  "live": {
    "every": 5,
    "minutes": 10,
    "append": true,
    "queries": [{ "url": "https://api.exchange.coinbase.com/products/BTC-USD/ticker", "columns": ["price"] }]
  }
}
```

## Architecture

The plugin is one hooks module that runs inside Claude Code and reaches the session only through the engine's `$` API.

```mermaid
flowchart TD
  model["Claude calls the chart tool"] --> check{"Permission check and<br/>the plugin's tool.check hook"}
  check -->|"deny"| refused["Refused"]
  check -->|"allow"| run["tool.run: parse the input"]
  run -->|"series or file"| load["Load and parse the data"]
  run -->|"live"| first["First poll"]
  load --> store[("$.state: one chart per call")]
  first --> store
  first --> timer["Timer: re-check permissions,<br/>poll, store"]
  timer --> store
  store --> render["ui.render: draw under the tool row"]
  load --> summary["Summary text for Claude"]
  first --> summary
```

| Path | Role |
| --- | --- |
| `plugins/charts/hooks/register.tsx` | The hooks: registers the tool and `/chart-stop`, runs the tool, draws the row, and owns the live timers and `$.state`. |
| `plugins/charts/hooks/spec.ts` | The tool's description, input schema and limits. |
| `plugins/charts/hooks/input.ts` | Input checks, URLs included. |
| `plugins/charts/hooks/chart.ts` | Loads inline and file data, picks the style, writes the summary. |
| `plugins/charts/hooks/live.ts` | One live poll: the permission gate, the MCP call or GET, parsing and merging. |
| `lib/` | Parsers (CSV, TSV, JSON, markdown tables) and renderers (braille, sparklines). `scripts/sync-lib.sh` copies it into `plugins/charts/hooks/lib/`. |

A live chart's first poll runs inside the tool call, so Claude gets its summary. After that a timer polls, re-checks permissions and redraws the row in place, and Claude sees no later polls. A chart stops when its time is up, on `/chart-stop`, after three failed polls in a row, on `/clear` or exit, and when `/rewind` goes back past its call. A plugin reload re-arms running charts.

## Security

The mod can read files, run MCP tools and fetch URLs on a timer. How that is kept in check:

- Every chart call goes through Claude Code's permission check with its input in view: the dialog in default mode, the classifier in auto mode.
- An allow rule for the chart tool, or a mode that allows everything, does not cover a live chart, or a file `Read` would not allow. A person is asked, and where nobody can be asked (`-p`) the call is refused.
- Every poll is checked again against deny and ask rules, `WebFetch(domain:...)` rules included.
- Only public URLs: localhost, private, link-local and cloud metadata hosts are refused. Polls are plain GETs with no headers, no redirects, a 20 s timeout and a 4 MiB cap. Parameter names that read as keys or tokens are refused.
- An MCP tool is polled only if its server marks it read-only.
- A file path is judged where it leads, so a symlink out of the project is refused unless `Read` allows its target.
- Subagents cannot start live charts, and at most 3 run at once.
- Errors do not quote file contents or URL responses.

The known gaps, such as DNS names that resolve to private addresses, are in [SECURITY.md](SECURITY.md).

## Limits

| What | Limit |
| --- | --- |
| Inline data | 50 series, 5,000 values each |
| Files | CSV, TSV or JSON, 4 MiB, 200,000 rows, 200 columns, 500,000 cells |
| Series drawn | 8 in braille, 20 as sparklines |
| Live charts | 3 at once, 4 queries each, every 5 to 600 s (default 15), for 1 to 240 min (default 30) |
| Live answers | 4 MiB, 20 s; with `append`, 5,000 points per series |
| Surfaces | Braille in the terminal; sparklines in the desktop app, VS Code and mobile |

## Development

```text
lib/                 parsers and renderers, the source of truth, tested with bun
plugins/charts/      the plugin; hooks/lib/ is a generated copy of lib/
tests/lib/           bun tests; tests/fixtures/ holds synthetic data
scripts/sync-lib.sh  copies lib/ into the plugin
```

After editing `lib/`, run `bash scripts/sync-lib.sh charts`. The checks:

```sh
bun test ./tests/lib
claude plugin test plugins/charts
claude plugin validate plugins/charts
bunx -p typescript tsc -p plugins/charts
```

The type check needs the engine's types, which Claude Code writes the first time it loads the plugin.

## License

MIT. See [LICENSE](LICENSE).
