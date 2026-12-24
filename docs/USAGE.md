# Usage

`/usage` answers two questions: **how much of each subscription is left, and
when it runs out at this pace**, and **what the same work would cost at
pay-per-token API rates**. Every harness on every machine counts.

## Subscriptions (the top of the page)

Each session host's agent reports every account it is logged in to, every
5 minutes and when the page is opened (at most once a minute):

| Account | Read from | Windows |
|---|---|---|
| Claude (Pro/Max) | `GET api.anthropic.com/api/oauth/usage` with the OAuth token in `~/.claude/.credentials.json`, the call Claude Code's `/usage` makes. The token goes to Anthropic only, never to the hub. | 5-hour session, weekly all models, weekly per model |
| ChatGPT (Codex) | `codex app-server`: `account/rateLimits/read` + `account/read` | whatever the plan has (5-hour, weekly, 30-day on Free) |

The hub keeps every snapshot for 35 days (`usage_limits`) and projects each
window (`server/usage.ts` `project`):

- **Pace** = the climb over the last hour (5-hour windows) or 12 h (longer
  ones) in the same window, once there is 30 minutes of it; before that, the
  average since the window began.
- **Runs out at** = now + what is left / pace, shown only if it lands before
  the reset; otherwise the page shows the projected percent at the reset.
- The tick on each bar is where an even pace would be by now.
- Amber: 75% used or projected to run out. Red: 90%, or out within the hour.

## Calls (the chart and the tables)

One row per model call in `usage_calls`, whatever the harness:

- **Archived sessions** (Claude Code anywhere, Codex hosted by AI Home): written
  at ingest from `message.usage` (`transcript.ts` `upsertCall`), key = API
  message id, max of each count across the call's blocks. A one-time backfill
  fills it from the messages already indexed, in slices so the hub keeps
  serving (`meta.usage_calls_backfill`). Rows outlive transcript pruning.
- **Runs not archived here** (`codex exec`, so the trading desk's runs): the
  agent parses `~/.codex/sessions/**/rollout-*.jsonl` (`token_count` events,
  model from `turn_context`) and ships rows (`usage.calls`). Rollouts whose
  originator is `ai-home` are skipped: AI Home already archived them.

The page used to group the whole messages table (630 MB) on every open; now
it reads `usage_calls` by its ts index, serves a cached answer at once and
recomputes in the background after a minute, and the browser shows its last
copy while the fresh one loads.

Cost uses first-party API rates (`PRICES` in `server/usage.ts`). A model
with no rate is counted and listed as unpriced.

## Adding a harness

In `agent/usage.mjs`, add one entry to `COLLECTORS`:

- `limits()` → `{ id, label, plan, ok, error?, windows: [{ win, label, pct, resets_at (ms), window_min }] }`
- `calls(sinceMs, machine)` → rows `{ key, session_id, ts, model, input, output, cache_read, cache_write, source, repo, entry }`;
  `input` excludes cached input. Keys must be stable: rows are upserted.

Add its rates to `PRICES`. An agent change reaches a machine only through
an agent update (docs/INSTALL.md "Updating").
