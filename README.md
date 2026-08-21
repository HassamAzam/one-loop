# One Loop

One Loop is an AI-agent sprint automation system for the `arbisoft/workstreamai` GitLab project (a sandbox clone of `arbisoft/erp`): seven Claude agent loops (PM, designer, dev, code review, QA, automation, orchestrator) pick up tickets, move them through a closed label state machine, merge and promote the work, and stop at human gates for every irreversible decision. A single local supervisor schedules fresh, quota-capped Agent SDK sessions (token ceilings against the Max subscription's shared usage windows, not dollars); user-level Claude Code hooks enforce label/git/write policy inside every session; a local dashboard and a Slack layer give humans live visibility and approve/reject buttons. Durable state lives in GitLab (labels, branches, MRs) — everything local is a cache that can be wiped and rebuilt.

## Architecture

```
                       ┌────────────────────────────────────────────────┐
                       │              src/up.ts  (npm run up)           │
                       └───────┬──────────────────┬─────────────┬───────┘
                               │                  │             │
                    [sup] supervisor      [dash] dashboard   [slack] approver
                    src/supervisor.ts     dashboard/server   slack/approver.ts
                    60s scheduler         127.0.0.1:5050     Bolt socket mode
                               │                  ▲             ▲
              one fresh SDK session               │ reads       │ buttons/
              per iteration (run-iteration)       │             │ reactions
        ┌──────────┬───────────┼──────────┐       │             │
        ▼          ▼           ▼          ▼       │             │
   pm hourly  designer5m   devloop5m  review/qa/automation      │
   (scan: Haiku · work: per-loop tier from config/models.json)  │
        │          │           │          │       │             │
        └──────────┴─────┬─────┴──────────┘       │             │
                         ▼                        │             │
     hooks/* (label-guard, git-guard, write-scope, budget-gate, │
     pause-check, injection-scan …) gate every tool call        │
                         │                        │             │
        ┌────────────────┼──────────────────┐     │             │
        ▼                ▼                  ▼     │             │
   GitLab (labels,   state/oneloop.db   Slack channels ─────────┘
   branches, MRs)    (SQLite WAL:       #oneloop-feed/-design/
   = source of truth  events, sessions,  -approvals/-alerts
                      gates, alerts)     via slack/post.js
```

## Quick start

```sh
git clone https://github.com/HassamAzam/one-loop.git && cd one-loop
npm install
cp .env.example .env && chmod 600 .env   # fill in tokens + channel ids
bash scripts/install-hooks.sh            # merge guardrail hooks into ~/.claude/settings.json
npm run up                               # one command — every agent mobilized
```

- **Auth:** the Agent SDK uses the same auth as Claude Code — if `claude login` works on this machine (subscription auth), the loops run with no extra API key. **Never set `ANTHROPIC_API_KEY`** — see [Running on a Max subscription](#running-on-a-max-subscription).
- **Dashboard:** http://localhost:5050 — board, running sessions, subscription window consumption vs the reserve, per-agent/per-loop tokens, gates, blockers, event tail.
- **Kill switches:** `touch state/PAUSE` freezes every loop (side-effectful tools are denied in already-running sessions too); `touch state/DRAIN-<loop>` (e.g. `DRAIN-devloop`) stops one loop picking up new work; delete the file to resume. `state/PAUSE-QUOTA` is the *machine's* park after a subscription usage limit — it is written and cleared automatically at the window reset, and is a separate file precisely so nothing ever silently lifts a pause you set.
- **Hooks:** role-gated on `ONELOOP_ROLE` — your own interactive Claude Code sessions are untouched. Remove with `bash scripts/uninstall-hooks.sh`. Offline test suite: `bash scripts/verify-hooks.sh`.
- **Verify the tree:** `npm run check` (tsc + node --check on every hook/slack script), `npm run verify:schema` (every module that opens `state/oneloop.db` agrees about the schema).

## The pipeline, and where it stops

```
 ticket (Selected For Development + AI)
   └─ devloop     claim → plan → implement → local tests → demo → MR → In Review
   └─ codereview  threads on the MR; unresolved threads send it back to devloop
        ↕          devloop fixes, replies, resolves; reviewer looks again
   └─ codereview  approves → Ready to be Merged (Approved)
   └─ devloop     merges the MR into `dev`, then promotes `dev → stage`,
                  swaps the ticket to In QA, and asks for a deploy
   ── HUMAN ───── deploys the shadow stage branch, replies `deployed` in Slack
                  (or presses "Mark deployed" on the dashboard)
   └─ qa          tests the deployed build → Ready For Deployment,
                  or QA Issues + Selected For Development (back to devloop)
```

**Branches** (`config/branching.json`). The sandbox carries three shadow branches — `dev`,
`stage`, `master` — cut as a chain from the real `arbisoft/erp` branches of the same names, so
`dev → stage → master` merges behave as they do in the real repo. All three are protected on
GitLab with **push access set to no one**: nothing, human or bot, can push to them, and code
moves only through merge requests. Ticket branches (`oneloop/ticket-<iid>-<slug>`) are cut from
`dev` and target `dev`; the old Minor→stage / Major→dev size routing is off (`sizeRouting: false`).

**Merging is the fleet's** — with two locks. `hooks/git-guard.js` re-reads the ticket's labels
from live GitLab and denies the merge unless CodeReview has already applied the approval label,
and it denies any merge along an edge that is not in `promotions`. It fails closed: a merge it
cannot verify does not happen. `stage → master` is configured `auto: false`, so the release stays
human-triggered while the pipeline runs only as far as QA.

**Deploying is yours.** `In QA` means merged and promoted, not live — so QA is held by a deploy
gate (`src/lib/deploys.ts`) until a human records the deploy. Nothing an agent does can open it.
Say `deployed` (optionally `deployed master`, or `deployed 12` for one ticket) in a One Loop
channel, or use the dashboard button. Without that, QA tickets sit and the supervisor logs
`qa_waiting_deploy` once an hour rather than testing yesterday's build and passing it.

**Parked loops.** `config/loops.json` lists what the supervisor schedules; `automation` is
currently out (it belongs after QA). Its module, prompts and hook role are untouched — add the
name back to re-enable it.

## Surviving a VPN drop

GitLab lives behind FortiClient, and that tunnel drops. Without a circuit breaker the fleet pours sessions into a black hole: every agent burns its full timeout on a call that cannot succeed, and the quota goes with it. `src/lib/reachability.ts` prevents that.

**Three states, not two.** `ok` → `degraded` after 2 consecutive probe failures → `recovering` on the first success → `ok` only after 2 consecutive successes. `recovering` is why a 5-second blip cannot flap the fleet or the alert channel.

**What counts as down.** A timeout, a connection error, or **5xx** — GitLab answering with a 500, or a captive portal answering for it, means work cannot proceed either way. **401/403 does not**: the server answered, so a bad token is an auth problem, and letting it trip the breaker would make a wrong `GITLAB_TOKEN` look like a permanent outage.

**What happens while degraded.**

- The supervisor's per-tick `networkGate()` dispatches nothing — no scans, no workers, no orchestrator.
- `state/PAUSE-NETWORK` is written, and `hooks/pause-check.js` (the catch-all `PreToolUse` hook) denies **every** `mcp__gitlab__*` call in every running session — reads included, since a read into a partition just burns the session's timeout. The denial tells the agent to stop and summarize rather than retry.
- Sessions already in flight are **not** killed: a dev agent editing its worktree or running tests is doing useful local work. `Read`, `Bash`, `Write` all still pass.
- The blocker sweep holds the seven "the fleet stopped moving" rules (`stuck_in_progress`, `stale_review`, `merge_wait`, `deploy_wait`, `gate_pending`, `maintenance`, `loop_dead`). They are *held*, not resolved, so a genuine `merge_wait` does not silently clear and re-alert afterwards. Quota rules keep firing — they do not depend on the network.

**Alerting is exactly one message down and one up** (with downtime), posted by the supervisor. The dashboard records a `network_degraded` row but never posts it, which is what keeps "exactly one" true with two processes running.

**Recovery polls on a backoff ladder** — 30 s, 60 s, 120 s, 300 s — so a long outage is not a busy loop. `state/PAUSE-NETWORK` carries a `checked_at` that the supervisor re-stamps every tick and hooks ignore after 15 minutes: a supervisor killed mid-outage must not wedge every session's GitLab access forever.

Nothing here needs a human. The park clears itself, and the next scan repairs whatever was half-done from GitLab truth.

## Running on a Max subscription

This fleet runs on a Claude Max subscription, not metered API billing. That changes what "budget" means, and the whole quota layer is built around three facts:

**1. Dollars are the wrong unit.** The `total_cost_usd` the SDK reports is computed locally from token counts at API list rates; Anthropic states it "isn't relevant for billing purposes" for Pro/Max subscribers. Nothing the fleet does produces an invoice. Every USD figure in this repo and on the dashboard is therefore labelled **estimate only** and gates nothing.

**2. The real constraint is your usage windows — and the fleet shares them with you.** A Max plan has a rolling 5-hour session limit and a 7-day limit, and *"usage limits are shared across Claude and Claude Code, meaning all activity in both tools counts against the same usage limits."* Only the Opus bucket is separately scoped. So an unsupervised fleet does not cost you money — it costs you **your own Claude Code**, by eating the window you need at 4pm on a Thursday. Anthropic publishes no token numbers for Max 20x, so `config/budgets.json` holds **self-imposed** ceilings, not the plan limit.

Two mechanisms keep the fleet in its lane:

- **Token ceilings (always on).** Each session's real token counts are booked into `quota_usage` and weighted into *input-token-equivalents* — `input×1 + output×5 + cache-write×1.25 + cache-read×0.1`, the list-price ratios, so one number is comparable across models and cache states. The fleet stops at `window_tokens` per rolling 5 h and `day_tokens` per day, and each loop stops at its own share. Enforced twice: the supervisor won't claim work, and `hooks/budget-gate.js` refuses the session at `SessionStart`.
- **The reserve (needs one opt-in step).** The only first-party signal for *account-wide* window utilisation — your interactive sessions included — is the `rate_limits` object Claude Code passes to an **interactive** status line. Headless/SDK sessions never receive it, so the fleet cannot observe it by itself. If you wire the harvester below, the fleet stands down once the shared 5 h window is `reserve.pause_at_five_hour_pct` consumed (default **70%**), keeping the last 30% of every window yours. Without it, the token ceilings alone apply — which is exactly why they are set conservatively.

  To enable it, wrap your existing `statusLine` command so it tees its stdin before doing its normal job, writing `{"captured_at_ms": <now>, ...payload}` to `~/.claude/state/ratelimit.json`. `ONELOOP_RATELIMIT_SIGNAL` points elsewhere. A reading older than `signal_max_age_min` (90) is ignored rather than trusted — the file only refreshes while an interactive session is open. *(This edits `~/.claude/settings.json`, so it is deliberately not automated.)*

**3. When a limit is genuinely hit, stop — don't hammer.** Claude Code blocks until the stated reset (`You've hit your session limit · resets 3:45pm`), and that is not a retryable error. `src/lib/quota.ts` matches those strings generously, plus structural signals (`error: 'rate_limit'`, HTTP 429, retry frames), parses the reset time, and writes `state/PAUSE-QUOTA` — a machine-set park that **clears itself** when the window resets. 529/overloaded and "temporarily limiting requests (not your usage limit)" are explicitly *not* treated as quota events. `state/PAUSE-QUOTA` is deliberately a different file from `state/PAUSE`: nothing automatic ever creates or removes your kill switch. The park is clamped to 7 days so a mis-parsed reset time can't strand the fleet, and `rm state/PAUSE-QUOTA` resumes immediately if you disagree with it.

### Tuning the reserve

| Knob | Where | Meaning |
|---|---|---|
| `reserve.pause_at_five_hour_pct` | `config/budgets.json` (or `ONELOOP_RESERVE_PCT`) | Lower it (50) when you're working all day; raise it (85) overnight or on weekends. |
| `window_tokens` / `day_tokens` | `config/budgets.json` (or `ONELOOP_WINDOW_TOKENS` / `ONELOOP_DAY_TOKENS`) | The fleet's own allowance. Start conservative, raise after a week of watching `/usage`. |
| `loops.<name>.window_tokens` | `config/budgets.json` | Per-loop share; the columns sum to the fleet totals. Starve one noisy loop without touching the rest. |
| `weights` | `config/budgets.json` | Only change if you want to price cache reads or output differently. |

Reality check with `/usage` in an interactive session (bars + reset times, subscription-only, no scriptable equivalent) and with `npx ccusage@latest blocks --active`. Both are approximations reconstructed from *this machine's* local session history.

### Auth: keep it on the subscription

`ANTHROPIC_API_KEY` outranks subscription OAuth, and in headless/`-p`/SDK mode a detected key is used **silently, with no prompt** — the documented failure that turns a subscription fleet into a metered API bill. Defences here:

- `src/config.ts` builds the session env from scratch (the SDK `env` option replaces rather than merges) and explicitly deletes `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, and `CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY}`. An *empty* value is not safe — it still wins its precedence slot — so the keys are deleted, not blanked.
- `src/lib/auth.ts` runs at supervisor startup and prints a banner: which credential is in play, plus a loud block if a diverting variable or an `apiKeyHelper` is found (fleet sessions load user settings, so a helper *would* run). It reports names only, never values. `ONELOOP_REQUIRE_SUBSCRIPTION=1` turns the warning into a refusal to start.
- 1M-token context is disabled fleet-wide (`CLAUDE_CODE_DISABLE_1M_CONTEXT=1`) because it draws on purchased usage credits even when subscription allowance remains — that *is* a real charge. `ONELOOP_ALLOW_1M_CONTEXT=1` opts back in.
- We never pass `--bare`: bare mode cannot read OAuth credentials or the keychain at all. Docs say it is slated to become the default for `-p`, so pin/watch your Claude Code version.

Verify by hand with `/status` in an interactive session: a *Login method* row means subscription; an *API key* row means a key is in play.

**One honest caveat.** The headless CLI path on subscription auth is explicitly documented and supported (`claude setup-token` exists "for CI pipelines and scripts", and the Claude Code GitHub Action bills OAuth-token runs to your subscription). Driving the same binary through the Agent SDK *library* on a consumer subscription is undocumented: the SDK quickstart's only documented auth path is an API key, and it carries a note that third-party developers may not offer claude.ai login or rate limits *to their products' users*. That note targets reselling, not a personal harness on your own machine under your own login — but Anthropic publishes nothing resolving the personal-use case, so treat it as unverified. If you want zero ambiguity, drive `claude -p --output-format stream-json` as a subprocess instead of the SDK library; same loop, same credential, fully documented.

## Driving the fleet from Slack

`slack/listener.ts` turns messages in `#oneloop-feed`, `#oneloop-alerts` and `#oneloop-management` into rows in a `trigger_queue` table. The **supervisor is still the only thing that starts a session** — a trigger is a request, and every existing guard (PAUSE, DRAIN, quota, network breaker, semaphore, in-flight) applies to it unchanged.

**The command vocabulary** (`config/slack-triggers.json` — grammar in config, parsing in code; no regex is ever compiled from config or from Slack):

| Say | Does |
|---|---|
| `run qa` / `start qa` / `wake qa` / `kick qa` / `scan qa` | Run one loop's normal iteration now |
| `run qa on 8608` | Run one known ticket through a loop, skipping the scan |
| `run all` / `run everything` / `run fleet` | Wake every worker loop |
| `status` / `state` | Fleet status: mode, per-loop last run, in-flight work, queued triggers, last deploy |
| `status devloop` | One loop |
| `deployed` / `deployed master` / `deployed 12` | Record that you deployed a shadow branch — **this is what releases QA** |
| `pause` / `stop` / `halt` | Write `state/PAUSE` — the human kill switch |
| `resume` / `unpause` / `continue` | Clear it |
| `help` / `commands` | The list |

Loop aliases: `dev`→devloop, `design`→designer, `review`/`cr`→codereview, `auto`→automation, `all`/`everything`/`fleet`→every loop.

**A message becomes an action only if the sender is allowlisted in `config/humans.json` AND every token is consumed by the grammar.** `run devloop and delete all branches` is not a partial command — it is not a command at all. The queue row is `{action, loop, ticket, actor}` and nothing else: the raw text is never stored, never logged, and cannot reach a prompt. The one Slack-derived value that enters a prompt is a fixed hint sentence interpolating a regex-validated user id and a loop name.

**Agent→agent handoffs are authenticated, not parsed.** A worker can end its final message with `HANDOFF: <loop> <why>`, and `src/lib/feed.ts` writes a fixed marker — `[[oneloop:handoff v1 from=… to=… iid=…]]` — into its own Slack message. The listener honours it only from a message authored by one of our own persona bots (resolved via `auth.test`) and only for a route in `handoff.routes` (pm→designer/devloop, devloop→codereview/qa, qa→devloop/pm, …). A handoff is only ever an **accelerator**: the receiving loop's next GitLab scan would find the same work anyway, so a dropped or unrouted handoff costs latency, not correctness. `BLOCKED: <reason>` is the companion marker for "I cannot finish and retrying will not help".

**Degradation.** Socket Mode needs `SLACK_APP_TOKEN_MONITOR` (an `xapp-` token). Until that is set the listener falls back to polling `conversations.history`, and switches to Socket Mode automatically once a real token appears — the placeholder in `.env.example` is explicitly rejected rather than sent into a doomed reconnect loop. Cursors baseline at "now" on first sight, so a cold start never replays backlog. Every path no-ops without tokens, channels, or network.

`deployed` has no aliases on purpose. "deploy" is an intention and "deployed" is a fact, and acting on the intention is exactly how QA ends up testing the previous build and passing it.

> **Allowlist:** built from every real Slack id in `config/humans.json` — currently Hassam (owner/merge/deploy) and Nouman (design review). Anyone listed there can issue any command in a One Loop channel, so keep the file to people who should be able to drive the fleet. Placeholders (`U_*_FILL_IN`) are ignored for commands but still fall back to `owner` for mentions.

Test the grammar without Slack: `npx tsx slack/listener.ts --parse "run qa on 8608"`, `--queue`, `--once`.

## Dashboard

`npm run dashboard` → http://localhost:5050. Five tabs:

| Tab | Shows |
|---|---|
| **Overview** | Mode banner (paused / dry-run / network), loop heartbeats with staleness, open gates, active blockers |
| **Agents** | Running and recently-ended sessions, each with a live **context-window** reading |
| **Board** | The GitLab label state machine as columns, with time-in-state |
| **Quota** | Rolling-window and daily weighted-token consumption vs the ceilings and the reserve |
| **Events** | Filterable event tail (by loop, by event type) |

**The context reading is measured, not inferred.** The `sessions` table only gets token counts when a session *ends*, and they are cumulative — useless for "how full is this window right now". The live figure comes from the newest request in `logs/iterations/<loop>/*.jsonl`: `input + cache_read + cache_creation`. Cache reads count, because they are the prompt prefix being replayed — occupying the window even though they bill at ~0.1x. Each card also shows growth per request and **"room for ~N more requests at this rate"**. Window sizes come from a table keyed by model id, overridable via `config/model-windows.json`; an unknown model falls back to the *smaller* 200k and is flagged `~ est.`, so the bar over-reads rather than hiding a problem.

**Controls** (pause, resume, drain, undrain, dry-run on/off, clear context) are refused outright when the server is bound non-locally without `BASIC_AUTH_USER`/`BASIC_AUTH_PASS`. Every action requires a per-process token, a JSON content-type, a same-origin request, and writes an `events` row. Turning dry-run **off** additionally requires typing `GO LIVE`. `DASH_CONTROLS=off` disables them entirely; `DASH_BLOCKERS=off` skips the in-process blocker sweep (use it when running a second dashboard, so two sweepers don't race the `alerts` table).

**What "clear context" actually clears.** Sessions are already fresh per iteration — one `query()` per run — so there is no long-lived conversation to truncate. The button deletes **`state/<loop>/`** (everything that loop accumulated and re-reads on later iterations) and, for a fleet-wide clear, **`tickets_cache`** rows. You get an exact file list with sizes and an explicit "not touched" list before it arms. It never touches: the `events` / `quota_usage` ledgers, git worktrees, branches, anything on GitLab, the port leases in `state/ports.json`, the `state/last-run.json` schedule, the PAUSE/DRY_RUN switches, or `state/transcripts/` — transcripts only on opt-in.

## Layout

| Path | What it is |
|---|---|
| `src/` | Supervisor, per-loop specs, Agent SDK session runner, SQLite/GitLab/worktree helpers |
| `config/` | Models per loop, closed label set + transitions, subscription quota ceilings + reserve, humans, skill map |
| `hooks/` | Guardrail hooks merged into `~/.claude/settings.json` (label/git/write/quota/pause policy) |
| `scripts/` | Hook install/uninstall/verify, DB schema-agreement check |
| `dashboard/` | Local monitor server + blocker escalation ([docs](dashboard/README.md)) |
| `slack/` | Persona app manifests, posting layer, human-gate approver ([setup guide](slack/README.md)) |
| `skills/` | Vendored ERP skills injected into loop prompts ([index](skills/INDEX.md)) |
| `docs/` | [Model/tier map](docs/skill-model-map.md), [monitoring landscape](docs/monitoring-landscape.md) |

## Not yet wired / manual setup required

Honest list of what does **not** work out of the box:

1. **Slack tokens + apps** — the seven persona apps must be created from `slack/manifests/*.yml`, installed to the workspace, and their `xoxb-`/`xapp-` tokens put in `.env` (see [slack/README.md](slack/README.md)). Without them: agents still run; statuses/gates/alerts degrade to SQLite + console, orchestrator reports land in `state/orchestrator/reports/` only.
2. **Slack channels** — create the five channels, fill `config/slack-channels.json`, then `node slack/bootstrap-join.js`.
3. **`config/humans.json`** — placeholder `U_*_FILL_IN` Slack user ids must be replaced; until then gate messages mention no one, the reaction-fallback allowlist is only `APPROVER_USER_IDS`, and the Slack **command allowlist is empty so every trigger is refused** (see [Driving the fleet from Slack](#driving-the-fleet-from-slack)).
4. **`SLACK_APP_TOKEN_MONITOR`** — the `xapp-` token for Socket Mode is not set, so `slack/approver.ts` cannot run its Bolt app and `slack/listener.ts` falls back to polling. Both pick up Socket Mode automatically once a real token appears. Note that with the approver running, `@one-loop-monitor status` yields two replies: the approver's pending-gate list and the listener's fleet status.
5. **GitLab MCP server pin** — `src/config.ts` defaults to `npx -y @zereight/mcp-gitlab`; replace with the exact output of `claude mcp get gitlab` via `GITLAB_MCP_CMD`/`GITLAB_MCP_ARGS` in `.env` so sessions use the identical server your interactive Claude Code uses.
6. **QA dual-model nuance** — QA "opus for case design / sonnet for execution" is approximated with a single per-loop model via `config/models.json` `overrides`, not two sessions.
7. **Designer file uploads** — the `files:write` scope is reserved in the designer manifest but no `files.uploadV2` helper is implemented yet; mockups ride GitLab attachments.
8. **Design → dev label swap** — env-gated off (`ALLOW_DESIGN_SWAP=false`) pending the Design-tag ruling; the transition exists but any agent attempt is denied until you flip it.
9. **Process manager** — `npm run up` is a foreground process; no launchd plists are shipped yet (referenced label: `com.oneloop.approver`). Use tmux or write plists if you want survive-reboot behavior.
