# Security

What the charts mod can reach, how each path is gated, and what is not covered.

## What it can do

- Read a CSV, TSV or JSON file that Claude names.
- Re-run an MCP tool on a timer.
- GET a public URL on a timer.

Everything else it does is drawing.

## How it is gated

**At the chart call.** The engine treats the tool as one that writes, so every call goes through the session's permission check with its full input in view: the dialog in default mode, the classifier in auto mode. The plugin's `tool.check` hook adds to that:

- A live chart never runs on an allow rule or an allow-all mode alone. A person is asked, with every host, tool, interval and duration named. Auto mode's classifier cannot answer this ask, and where nobody can be asked the call is refused.
- Under an allow, a file chart goes to a person when `Read` would not allow the file.
- A file path is judged where it leads: through a symlink, `..`, or macOS's `/tmp`. If it leads outside the working directories to a file `Read` does not allow, the chart is refused and the reason names the real path. A retry with that path shows the real file to the dialog or the classifier. The run checks again right before reading.
- A `Read` deny on the path, or on where it leads, refuses the chart.
- A subagent cannot start a live chart.

**On every poll.** A mod's own tool calls get no dialog, so before each poll the plugin asks the session how it would decide each query. A deny, an ask from a rule, a plugin or a setting, or an organization limit stops the chart. MCP tools must be marked read-only by their server. URL hosts are held to `WebFetch(domain:...)` rules from every source, `--disallowedTools` included.

**URLs.** http or https only. A poll is a GET with no headers and no body; redirects are not followed; the timeout is 20 s and answers are capped at 4 MiB. Refused hosts: addresses written as private, loopback, link-local or cloud metadata (IPv4-mapped, NAT64, 6to4 and Teredo forms too), and local names such as `localhost`, `.local` or `.internal`. A user name or password in the URL, and parameter names that read as keys or tokens, are refused.

**What reaches Claude.** The summary (min, average, max and last value per series) and the series names, which can come from the data. A failed URL poll reports its status, media type and size, never its body. File errors never quote the file. An MCP tool's error, or its answer when it holds no table, is quoted, cut to 200 characters.

**Lifetime.** At most 3 live charts run at once, each for up to 240 minutes. `/chart-stop` stops them all. `/clear`, a resume or an exit stops them, and so does a `/rewind` past a chart's call.

## Known gaps

- A public DNS name that resolves to a private address is not caught, since a mod has no DNS API. Block such names with `WebFetch(domain:...)` deny rules.
- The checks cover hosts and parameter names, not parameter values or URL paths, so a URL can carry data out in a value. Read the URLs before you approve a live chart.
- PreToolUse hooks do not see URL polls. MCP polls pass them, but there an ask counts as an allow.
- A server's read-only mark is its own claim.
- A link inside the project to another file in the project is read where it leads, even when a `Read` ask rule covers that file.
- A link changed between the last check and the read is followed. No file API closes that race.
- The path check runs before anyone approves, so a refusal can tell Claude that a file outside the project exists.
- The parameter-name rule is hygiene, not a guarantee. Some credential names pass, and some harmless ones are refused (`appid=730`, `tokens=ETH,BTC`).
- Bypass mode was not tested with the plugin's prompts.

## Reporting

Open an issue at https://github.com/valentin-naboka/claude-charts/issues.
