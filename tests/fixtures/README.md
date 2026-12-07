Synthetic data for the lib tests, saved as plain files the generic parser in `lib/data.ts` reads. No real system is behind them: every value comes from `rng` in `tests/lib/helpers.ts`, each `r()` below being its next draw.

- `cpu.csv`: CPU time by state in percent, 9 rows of time, iowait, softirq, system and user, every 107 s from 2026-01-15T09:02:41Z. With `r = rng(11)`, each row draws 0.2 + 0.4 r(), 1 + 0.8 r(), 7 + 3 r() and 22 + 10 r(), in that order, rounded to 2 decimals.
- `requests.json`: requests and errors per minute, 28 rows of `{ time, requests, errors }` from 2026-01-15T09:01:00Z. With `r = rng(7)`, row i (from 0) has requests = round(1000 + 150 sin(i / 4) + 60 (r() - 0.5)), then errors = round(22 + 12 sin(i / 3 + 1) + 8 (r() - 0.5)).

The tests assert values computed from these rows, so a regenerated file needs its expectations updated.
