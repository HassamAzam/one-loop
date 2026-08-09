# One Loop

One Loop is an AI-agent sprint automation system for the `arbisoft/erp` GitLab project: seven Claude agent loops (PM, designer, dev, code review, QA, automation, orchestrator) pick up tickets, move them through a closed label state machine, and stop at human gates for every irreversible decision. A single local supervisor schedules fresh, budget-capped Agent SDK sessions; user-level Claude Code hooks enforce label/git/write policy inside every session; a local dashboard and a Slack layer give humans live visibility and approve/reject buttons. Durable state lives in GitLab (labels, branches, MRs) — everything local is a cache that can be wiped and rebuilt.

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

- **Auth:** the Agent SDK uses the same auth as Claude Code — if `claude login` works on this machine (subscription auth), the loops run with no extra API key.
- **Dashboard:** http://localhost:5050 — board, running sessions, per-agent token/cost usage, gates, blockers, event tail.
- **Kill switches:** `touch state/PAUSE` freezes every loop (side-effectful tools are denied in already-running sessions too); `touch state/DRAIN-<loop>` (e.g. `DRAIN-devloop`) stops one loop picking up new work; delete the file to resume.
- **Hooks:** role-gated on `ONELOOP_ROLE` — your own interactive Claude Code sessions are untouched. Remove with `bash scripts/uninstall-hooks.sh`. Offline test suite: `bash scripts/verify-hooks.sh`.
- **Verify the tree:** `npm run check` (tsc + node --check on every hook/slack script).

## Layout

| Path | What it is |
|---|---|
| `src/` | Supervisor, per-loop specs, Agent SDK session runner, SQLite/GitLab/worktree helpers |
| `config/` | Models per loop, closed label set + transitions, per-loop budgets, humans, skill map |
| `hooks/` | Guardrail hooks merged into `~/.claude/settings.json` (label/git/write/budget/pause policy) |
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
