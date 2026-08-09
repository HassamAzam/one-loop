# Vendored Skills Index

These skills are vendored (copied, not symlinked) from Hassam's user-level skill set
(`~/.claude/skills/`) and the ERP repo skill set (`~/Documents/erp/.claude/skills/`) so One Loop
sessions can load them without depending on either location existing on the host. Re-vendor
deliberately when a source skill changes — nothing syncs automatically.

| Skill | Source | Used by loop(s) | What it does |
|---|---|---|---|
| `designer` | user | designer | Staged design workflow: feature plan → hi-fi screens → clickable prototype, with a feedback round per stage that splits one-off tweaks from persistent design-system rules. Stages work into the Claude Design project; nothing ships until product owner Muhammad Nouman explicitly approves. |
| `design-agent` | user | designer | The Workstream ERP designer persona: turns a brief into hi-fi mockups grounded in the live design system (navy catalinaBlue, Lato/Montserrat, leave-capsule pills) so screens look native to the product, not generic AI output. |
| `create-demo` | user | designer, qa, automation | Drives a flow in the browser, screenshots each step, annotates click targets (numbered marker + box + callout), and assembles a shareable `DEMO.md` or silent video. One Loop uses it for design sign-off packets and QA evidence on tickets (per standing rule: only demos go on tickets). |
| `slack-agent` | user | designer | One iteration of the Slack design agent: poll the `#ai-design-agent` channel via the `claudelocal` bot, spawn a fresh per-ticket design subagent, post the resulting design doc to the GitLab ticket, and ask in-thread whether to keep or discard. Includes `watch.py` (trigger watcher), `slack_api.py` (read-path helper), `state.example.json` (bootstrap state). |
| `planning-methodology` | erp | pm, dev | Feature-planning methodology: ticket analysis, reuse-first research, the plan template, and the approval workflow that gates coding. Dev loop runs it before any implementation; PM loop borrows its ticket-analysis conventions. |
| `pick-base-branch` | erp | dev | Decides base == target == the environment branch where the issue was discovered (feature default `dev`), per `.claude/rules/branching.md`, then prints the branch-creation commands. Keeps Minor→stage / Major→dev MR targeting honest. |
| `django-backend-standards` | erp | dev, review | Django coding rules and data-migration practice for the ERP repo (logic in views/utils, serializers in `serializers.py`, ViewSets for CRUD, migration safety). Dev loop follows it; review loop treats it as ground truth. |
| `react-frontend-standards` | erp | dev, review | React rules: strict container/component separation, 200-line file / 50-line function caps, functional + arrow components, styling and form conventions. Same dev-writes / review-checks split. |
| `django-query-optimisation` | erp | dev, review | N+1 detection and resolution patterns for Django/DRF list views: `select_related` / `prefetch_related` / `annotate`, and the `SerializerMethodField`-hits-the-DB trap. |
| `python-linting` | erp | dev, qa | Mandatory flake8 + pylint pass on every changed `.py` file (migrations excluded via rc files) plus test-naming conventions. Runs before any commit the dev loop makes. |
| `script-writing-standards` | erp | dev, automation | Rules for standalone scripts (`scripts/`, fix-data, investigate-data, seeds): fabricated test-data conventions, scope constants, dry-run defaults. Additive to backend standards + linting. |
| `util-reuse-methodology` | erp | dev, review | DRY methodology: search patterns, overlap scoring, placement rules, and the output format used to find and flag duplicate helpers instead of adding new ones. |
| `mr-metadata` | erp | dev | Governs every MR the dev loop creates: human-readable title (never a raw commit message) and a mandatory `[closes <ticket_url>]` line in the description. |
| `mr-change-logger` | erp | dev, qa | Generates the MR changelog: Changes Made (Added/Modified/Removed/Database), Area of Impact with risk level, and a QA guide — the handoff artifact the QA loop reads. |
| `erp-code-review` | erp | review | Review orchestrator: dispatches backend / frontend / util-reuse reviewer agents in parallel and aggregates into a paste-ready GitLab review with severity labels (`refs/` holds the layered checklists and severity rules). |

Deliberately **not** vendored: `comms-bridge`, `notion-ticket-planner` (Hassam's personal phone/Notion loops — out of One Loop's scope), `django_query_optimization` (older duplicate of `django-query-optimisation`), and the ERP repo's unrelated skills (`app-claude-md`, `claude-md-writing`, `graphify-knowledge-graph`).

## Audit notes (secrets / machine-detail sweep, 2026-08-09)

Every vendored file was grepped for token patterns (`xoxb-`, `xoxp-`, `glpat-`, `sk-ant-`, `ghp_`,
`Bearer`, `password`, `secret`) and for absolute paths leaking machine details. Findings and actions:

- **No literal credentials anywhere.** The only `Bearer` hit is `slack-agent/slack_api.py`
  constructing an auth header from a token it reads at runtime out of `~/.claude.json`
  (`mcpServers.slack.env.SLACK_BOT_TOKEN`); the token itself is never stored or printed.
- **Removed** `slack-agent/state.json`, `slack-agent/last-precompact.json`, and
  `slack-agent/.watch-last-emit.json` — live runtime state from a real session (an in-flight
  design job for ticket #8561, processed-message cursors, and session-specific
  `/private/tmp/claude-502/...` scratchpad paths). Replaced by a clean
  `state.example.json` (the bootstrap file `SKILL.md` already documents).
- **Parameterized** `create-demo/scripts/start-worktree-webpack.sh` — it hardcoded
  `cd /Users/hassam.azam/Documents/erp/.claude/worktrees/invoice-email-attachments`; it now takes
  `<worktree-dir> [port]` as arguments.
- **Kept, intentionally:** Slack workspace IDs (`U07AGQRJF28` Hassam, `U07TE5DJ856` Nouman,
  `U0BMZ8KV0BW` bot) and teammate names inside `slack-agent`, `designer`, and `watch.py` — the
  trigger/authorization rules are keyed on those IDs and the skills break without them. They are
  internal workspace identifiers, not secrets. Likewise `gitlab.arbisoft.com` / `arbisoft/erp`
  references, which are the system's actual target.
- **Kept:** tilde-relative paths (`~/Documents/erp-demos/`, `~/.claude/plugins/...`) in
  `create-demo` — user-relative, not machine-identifying; they describe where that skill puts its
  output on whatever host runs it.
