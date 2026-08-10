# One Loop

One Loop is an AI-agent sprint automation system for the `arbisoft/erp` GitLab project: seven Claude agent loops (PM, designer, dev, code review, QA, automation, orchestrator) pick up tickets, move them through a closed label state machine, and stop at human gates for every irreversible decision. A single local supervisor schedules fresh, quota-capped Agent SDK sessions (token ceilings against the Max subscription's shared usage windows, not dollars); user-level Claude Code hooks enforce label/git/write policy inside every session; a local dashboard and a Slack layer give humans live visibility and approve/reject buttons. Durable state lives in GitLab (labels, branches, MRs) — everything local is a cache that can be wiped and rebuilt.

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
- **Verify the tree:** `npm run check` (tsc + node --check on every hook/slack script).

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

## Layout

| Path | What it is |
|---|---|
| `src/` | Supervisor, per-loop specs, Agent SDK session runner, SQLite/GitLab/worktree helpers |
| `config/` | Models per loop, closed label set + transitions, subscription quota ceilings + reserve, humans, skill map |
| `hooks/` | Guardrail hooks merged into `~/.claude/settings.json` (label/git/write/quota/pause policy) |
| `scripts/` | Hook install/uninstall/verify |
| `dashboard/` | Local monitor server + blocker escalation ([docs](dashboard/README.md)) |
| `slack/` | Persona app manifests, posting layer, human-gate approver ([setup guide](slack/README.md)) |
| `skills/` | Vendored ERP skills injected into loop prompts ([index](skills/INDEX.md)) |
| `docs/` | [Model/tier map](docs/skill-model-map.md), [monitoring landscape](docs/monitoring-landscape.md) |

## Not yet wired / manual setup required

Honest list of what does **not** work out of the box:

1. **Slack tokens + apps** — the seven persona apps must be created from `slack/manifests/*.yml`, installed to the workspace, and their `xoxb-`/`xapp-` tokens put in `.env` (see [slack/README.md](slack/README.md)). Without them: agents still run; statuses/gates/alerts degrade to SQLite + console, orchestrator reports land in `state/orchestrator/reports/` only.
2. **Slack channels** — create the five channels, fill `config/slack-channels.json`, then `node slack/bootstrap-join.js`.
3. **`config/humans.json`** — placeholder `U_*_FILL_IN` Slack user ids must be replaced; until then gate messages mention no one and the reaction-fallback allowlist is only `APPROVER_USER_IDS`.
4. **GitLab MCP server pin** — `src/config.ts` defaults to `npx -y @zereight/mcp-gitlab`; replace with the exact output of `claude mcp get gitlab` via `GITLAB_MCP_CMD`/`GITLAB_MCP_ARGS` in `.env` so sessions use the identical server your interactive Claude Code uses.
5. **QA dual-model nuance** — QA "opus for case design / sonnet for execution" is approximated with a single per-loop model via `config/models.json` `overrides`, not two sessions.
6. **Designer file uploads** — the `files:write` scope is reserved in the designer manifest but no `files.uploadV2` helper is implemented yet; mockups ride GitLab attachments.
7. **Design → dev label swap** — env-gated off (`ALLOW_DESIGN_SWAP=false`) pending the Design-tag ruling; the transition exists but any agent attempt is denied until you flip it.
8. **Process manager** — `npm run up` is a foreground process; no launchd plists are shipped yet (referenced label: `com.oneloop.approver`). Use tmux or write plists if you want survive-reboot behavior.
