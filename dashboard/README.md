# dashboard/ — One Loop local monitor

One always-on process renders `state/oneloop.db` at **http://127.0.0.1:5050** and runs the
blocker rules every 60 s. Deliberately boring: `node:http` + `better-sqlite3` + one
dependency-free HTML page. No Docker, no Grafana, no cloud.

```
npx tsx dashboard/server.ts                          # local only (default)
npx tsx dashboard/server.ts --host 0.0.0.0           # LAN/Tailscale exposure (read below first)
DASH_HOST=100.x.y.z DASH_PORT=5050 npx tsx dashboard/server.ts
npx tsx dashboard/blockers.ts --once                 # one manual blocker sweep (testing)
```

Files:

| File | Purpose |
|---|---|
| `server.ts` | HTTP server: serves `index.html`, `/api/state` (JSON snapshot), `/healthz`; starts the blocker loop in-process |
| `index.html` | The dashboard page — polls `/api/state` every 5 s, renders everything client-side |
| `blockers.ts` | 60 s blocker evaluator + Slack escalation with dedup/backoff |
| `db.ts` | Opens `state/oneloop.db` (WAL, busy_timeout), creates the schema `IF NOT EXISTS`, defensive query helpers, `.env` loader, UTC-safe timestamp parsing |

The monitor is **read-mostly**: the only table it writes is `alerts` (blocker dedup state).
Loops keep running and appending to SQLite while the monitor is down — you only lose the
dashboard and alerting.

## Environment variables

| Var | Meaning |
|---|---|
| `DASH_HOST` / `--host` | Bind address. Default `127.0.0.1`. Set `0.0.0.0` or a Tailscale IP to expose. |
| `DASH_PORT` / `--port` | Port, default `5050`. |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASS` | When both set, every request needs HTTP Basic auth (timing-safe compare). **Set these whenever the bind is non-local.** |
| `ONELOOP_ROOT` | Repo root override; default `~/Documents/one-loop`. |
| `ONELOOP_WINDOW_TOKENS` / `ONELOOP_DAY_TOKENS` | Override the fleet's weighted-token ceilings from `config/budgets.json` (drives the quota gauges + `quota80`). |
| `ONELOOP_RATELIMIT_SIGNAL` | Path to the harvested status-line `rate_limits` snapshot; default `~/.claude/state/ratelimit.json`. Absent = the account-wide gauge reads "no signal". |
| `ONELOOP_ALERTS_CHANNEL` | Fallback alerts channel id if `slack/post` can't resolve one itself. |

All of these can live in the mode-600 `.env` at the repo root (loaded in-process, never printed).

## Pane by pane

### Subscription quota — fleet consumption vs reserve (the headline pane)
Leads with what actually constrains a Max subscription: three gauges — the fleet's burn in
the rolling 5 h window and today (weighted tokens vs the ceilings in `config/budgets.json`),
and the **account-wide** 5 h/7 d utilisation including your own interactive sessions. The
blue tick on each bar is the **reserve line**: past it the fleet stands down and the rest of
the window is yours. The account gauge reads "no signal" unless the status-line harvester is
installed — headless sessions cannot see `rate_limits` (see the main README).

Below it, one row per **agent** (`loop:kind` from the `quota_usage` ledger): today's session
count, **weighted tokens** (the gated quantity), input/output/cache read-write, a share-of-
window-burn bar, and a **7-day sparkline** of weighted tokens drawn on a canvas
(dpr-aware, last point emphasized). The model id(s) the agent used today sit next to its
name — so a scan-tier Haiku trigger and an Opus heavy worker are separately visible.
The right-hand table puts each loop against its own slice of the window and day.

USD appears once, small, at the bottom, explicitly labelled **estimate only, not billed**:
on a subscription `total_cost_usd` is a local list-rate computation, not a charge.

Data source: the `quota_usage` ledger, written by the supervisor from every session's SDK
result message (`modelUsage`/`usage`). Weighted tokens = `input×1 + output×5 +
cache-write×1.25 + cache-read×0.1`, the weights in `config/budgets.json`.

### Per loop vs its share
Weighted tokens per loop in the rolling window and today, each against that loop's
`loops.<name>` share in `config/budgets.json`, with a meter (amber ≥80%, red ≥100%). The
per-loop shares sum exactly to the fleet ceilings, so a single greedy loop stalls itself
rather than the whole fleet.

### Loop heartbeats
One dot per loop. Green under 1.25x the loop's expected interval, amber under 2x, red past
2x (the same 2x threshold the `loop_dead` blocker uses). Shows last-run age and the loop's
last error if the previous iteration failed.

### Running sessions
Open sessions (`sessions.ended_at IS NULL`, with an events-derived fallback if the
supervisor crashed before writing the row): session id, agent, ticket, **model, turn
count, live input/output tokens and an `est $` figure** (list-rate estimate, not a charge),
current tool, elapsed time.

### Ticket board (workflow labels)
Mirror of `tickets_cache`, grouped by the closed workflow swap set (Need
discussion/confirmation → … → Ready For Deployment), each ticket with **time in current
state** (amber >8 h, red >24 h — `updated_at` only bumps when the label set changes).
Persistent markers `Minor` / `Major` / `AI` / `No QA` render as amber marker pills.

### Pending human gates
Undecided rows from `gates` (design_review / qa_cases / merge / deploy / ws_go_ahead) with
age — red past 4 h, matching the `gate_pending` blocker.

### Blockers
Unresolved rows from `alerts`: rule, key, since-when, how many times Slack was pinged.
Empty + green means nothing is stuck.

### Last 50 events
Raw tail of `events` — every hook firing, label swap, guard deny, session start/end.
`detail` is truncated to 120 chars; full JSON lives in the DB.

### PAUSED / DRAINING banner
Red banner when `state/PAUSE` exists or any `state/DRAIN-<loop>` file is present.

## Blocker rules (blockers.ts)

Evaluated every 60 s against SQLite only (no GitLab/Slack reads — the loops already
mirrored everything). Each firing posts one message to `#oneloop-alerts` via
`slack/post` (`postAlert`, monitor persona) mentioning the responsible human from
`config/humans.json`; placeholder ids (`U_..._FILL_IN`) are skipped until filled in.
If `slack/post` is absent or fails, the alert falls back to the process console — an
alert is never lost silently.

| Rule | Condition | Mentions |
|---|---|---|
| `stuck_in_progress` | `In Progress` ticket with no events row in >4 h | owner |
| `stale_review` | `In Review` >12 h | owner |
| `merge_wait` | `Ready to be Merged (Approved)` >12 h | merge |
| `deploy_wait` | `QA Issues` or `Ready For Deployment` >24 h | deploy |
| `gate_pending` | undecided gate >4 h | the gate's human |
| `maintenance` | `maintenance_block` event in last 24 h | deploy + owner |
| `quota80` | loop or fleet ≥80% of its weighted-token share, per rolling window or per day | owner |
| `quota_park` | a Claude subscription usage limit was hit; `state/PAUSE-QUOTA` is live | owner |
| `loop_dead` | heartbeat older than 2x the loop's expected interval | owner |

Dedup and escalation: first firing alerts immediately; repeats wait 2 h → 4 h → 8 h,
hard cap **4 alerts per key per day**. When a condition clears, the alert auto-resolves
silently (history stays in the `alerts` table). Silence a flapping key for the day:

```
sqlite3 state/oneloop.db "UPDATE alerts SET fires_today=4, day=date('now') WHERE rule='stale_review' AND key='8441'"
```

Don't run `blockers.ts` standalone alongside `server.ts` — two sweepers race the dedup
table and can double-post. `--once` is fine for testing.

## "Monitored from everywhere" — exposing the dashboard safely

In order of preference:

1. **Tailscale (recommended).** Keep both machines on the tailnet and bind the dashboard
   to the Mac's Tailscale IP only — not `0.0.0.0`:

   ```
   DASH_HOST=$(tailscale ip -4) npx tsx dashboard/server.ts
   ```

   The port is then reachable exclusively over the tailnet (WireGuard-encrypted,
   device-authenticated) and invisible to the LAN/internet. Set
   `BASIC_AUTH_USER`/`BASIC_AUTH_PASS` anyway as a second layer — one env line, and it
   protects you if the bind ever gets widened. `tailscale serve 5050` is an alternative
   that adds HTTPS while keeping the server itself on 127.0.0.1.

2. **SSH tunnel.** No exposure at all: keep the default 127.0.0.1 bind and from the
   remote machine run `ssh -L 5050:localhost:5050 <mac>` → open `http://localhost:5050`.

3. **LAN bind (`--host 0.0.0.0`) — last resort.** Only with Basic auth set, only on a
   network you trust. The server prints a loud warning if you bind non-locally without
   credentials. Never port-forward this through a router: the dashboard is read-only but
   leaks ticket titles, spend, and internal state; Basic auth over plain HTTP is
   sniffable outside a WireGuard/SSH channel.

Credentials note: `BASIC_AUTH_USER`/`BASIC_AUTH_PASS` are read from the environment or the
mode-600 `.env` — never commit real values anywhere.

**Server phase (Ubuntu box, per the migration plan):** the dashboard keeps the 127.0.0.1
bind on the server too. Reach it with `ssh -L 5050:localhost:5050 ubuntu@<dev-stage-box>`
through the VPN, or put the server on the tailnet and repeat option 1. Phase-2 telemetry
(OTel → collector → Grafana/New Relic) is additive; this SQLite dashboard keeps running in
parallel because it drives the blocker rules and the board mirror.

## Ops quick reference

- Status in 10 s: open the dashboard, or `curl -s localhost:5050/api/state | python3 -m json.tool | head -50`. Red dot or non-empty Blockers = act; otherwise walk away.
- Pause everything: `touch state/PAUSE` (red banner). Resume: delete it.
- Drain one loop: `touch state/DRAIN-devloop`. Resume: delete it.
- Health probe for launchd/uptime checks: `GET /healthz` → `ok`.
- The DB is WAL: `sqlite3 state/oneloop.db` reads are always safe while loops write.

## Timestamp gotcha (already handled, don't reintroduce)

SQLite's `datetime('now')` emits naive UTC (`YYYY-MM-DD HH:MM:SS`). JavaScript's
`Date.parse` treats that format as **local** time — on a UTC+5 machine every age
computation would be 5 h wrong, which both misfires rules and defeats the re-alert
backoff. All age math in `server.ts` / `blockers.ts` / `index.html` therefore goes
through `parseTs()`, which assumes UTC for zone-less timestamps. Use it for any new
time-based rule.
