# Skill / Model Tier Map

How One Loop decides which Claude model runs which work, and which vendored skills ride along at
each tier. The authoritative config is **`config/models.json`** (owned by the runtime — this doc
describes the contract, it is not the source of truth).

## Two tiers, one rule

Every loop iteration is a **fresh Agent SDK session**, and each session is either a *scan* or a
*worker*:

- **Scan tier — `claude-haiku-4-5-20251001`.** The trigger pings: list GitLab issues/MRs, diff the
  label snapshot against SQLite, decide "is there work?", exit. 12–15 turns, no repo checkout, no
  skills loaded, structurally read-only (`disallowedTools`). This runs every few minutes across all
  six loops, so it must be the cheapest competent model — Haiku's job is classification, not
  judgment. Compaction is blocked outright on scans: a poll that hits auto-compact is
  malfunctioning, and it is cheaper to end the iteration and restart fresh next tick.
- **Heavy tier — per-loop, defaulting to `claude-opus-5`.** The worker sessions that actually
  design, code, review, test, or supervise. These load the vendored skills and consume nearly all of
  the fleet's subscription-window token allowance, so this is the knob worth tuning per loop.

## Per-loop heavy tiers

| Loop | Heavy tier | Why | Skills loaded at this tier |
|---|---|---|---|
| pm | opus (default) | Plane→GitLab ticket synthesis is low-volume but every downstream loop inherits its mistakes; ticket quality is the cheapest place to buy accuracy. | `planning-methodology` (ticket-analysis conventions) |
| designer | **opus** | Taste + design-system fidelity + multi-turn Slack iteration with Nouman; the weakest link is judgment, not throughput. | `designer`, `design-agent`, `slack-agent`, `create-demo` |
| dev | **opus** | Writes real MRs against `arbisoft/erp`; must hold plan, standards, and reuse discipline across a long session. | `planning-methodology`, `pick-base-branch`, `django-backend-standards`, `react-frontend-standards`, `django-query-optimisation`, `python-linting`, `script-writing-standards`, `util-reuse-methodology`, `mr-metadata`, `mr-change-logger` |
| review | **sonnet, escalate to opus** | Checklist-driven and heavily scaffolded by `erp-code-review` (severity rules, layered refs), so Sonnet is the volume default at max 10 concurrent reviews; bump a review to opus when the MR is Major, touches auth/payroll/migrations/shared utils, or a prior round bounced. | `erp-code-review`, `util-reuse-methodology`, `django-query-optimisation`, both standards skills as ground truth |
| qa | **opus** | Writes test cases from the ticket and drives a real browser against stage — long-horizon, stateful, and the last gate before humans deploy. | `mr-change-logger` (reads the QA guide), `create-demo` (evidence capture), `python-linting` |
| automation | opus (default) | Runs only on a cleared stage and gates release — rare, high-stakes combined-state verification. | `script-writing-standards`, `create-demo` (evidence) |
| orchestrator | **opus** | Monitor-only (never in the control path): cross-checks the runner's pre-digested SQLite summary against GitLab and writes the fleet report every 180 min. Low frequency, high synthesis. | none (report-writing only) |

Dev/QA/automation heavy tiers are **starting guesses** — the execution plan flags them for revisit
against week-1 token data from the dashboard, alongside the per-loop shares in `budgets.json`.

## The contract with `config/models.json`

The runtime resolves a session's model as: **per-loop override → heavy default → (scan sessions
always use the scan entry)**. Concretely the file carries three things — a `scan` model id, a
default heavy model id, and an optional per-loop override map keyed by loop name (`pm`, `designer`,
`dev`, `review`, `qa`, `automation`, `orchestrator`). Nothing else in the system names a model id:
loops, hooks, and the dashboard all read this file.

## Changing a tier in one line

Edit the loop's entry in `config/models.json` — e.g. flip the review loop's override from a Sonnet
id to `claude-opus-5` — and save. No code change, no restart of anything long-lived: every
iteration launches a fresh session, so the next tick of that loop picks up the new model. Model
ids are dated snapshots; when a new snapshot ships, the same one-line edit rolls the fleet forward
(or back) per loop.
