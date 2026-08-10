# Monitoring Landscape — Phase 2 Options

Survey (2026-08) of open-source observability and token-monitoring tools relevant to the One Loop
fleet. Context: phase 1 already gives us a SQLite event log written by hooks and the localhost:5050
dashboard; the SessionStart quota hook enforces the fleet's share of the Max subscription's usage windows (weighted tokens, not dollars). Phase 2 is about *depth* — per-iteration traces,
tool-call timelines, cross-loop cost attribution — without adding a SaaS dependency. Two facts
shape every verdict below: the Agent SDK runs the Claude Code CLI as a child process, and that CLI
has **OpenTelemetry instrumentation built in** (spans per model request and tool execution, token
and cost metrics, structured log events), enabled purely by environment variables pointing at any
OTLP endpoint. And the SDK's own result stream already carries `total_cost_usd`, `duration_ms`,
`num_turns`, and a per-model usage breakdown per `query()` — which is what our SQLite log captures
today.

## Built-in OTel + a self-hosted OTLP backend (OpenObserve / SigNoz / existing New Relic)

The zero-new-code baseline: set the CLI's OTel env vars in the supervisor's session launcher and
every model request, tool call, MCP request, and subagent across all seven roles lands as spans and
metrics in whatever OTLP sink we choose. OpenObserve is a single static binary (deploys in minutes,
covers infra + LLM telemetry together); SigNoz is a heavier but polished ClickHouse-backed stack
with a documented Claude Agent SDK guide. Both are fully self-hostable. Notably, the ERP dev/stage
server already ships APM data to New Relic, which accepts OTLP — so phase 2 could start by pointing
the fleet at an account we already operate, with zero new infrastructure.

**Fit: highest.** Integration effort: near-zero for emission (env vars in one place — the session
launcher), small for the backend (one binary or one docker-compose on the target server). The
trade-off is generic APM ergonomics: dashboards must be built by hand, and there is no LLM-native
concept of "session replay" or prompt inspection.

## Langfuse

The most-used open-source LLM observability platform: tracing with nested spans, cost/token
metrics per trace, prompt management, evals, and dashboards that understand LLM concepts natively
(generations, usage, model ids). Self-hostable via Docker Compose (Postgres + ClickHouse + Redis —
a real multi-service stack, ~5-minute start but non-trivial to operate). Accepts OpenTelemetry
traces, so the same built-in CLI instrumentation above can feed it — no per-loop code.

**Fit: strong** as the phase-2 "deep inspection" layer once the plain-OTel baseline proves
insufficient: it would give per-iteration traces we can click through when a loop misbehaves,
with cost attribution per loop/session out of the box (map loop role → Langfuse tags via OTel
resource attributes). Integration effort: low-medium — emission is the same env vars; the work is
running the stack and defining the tag conventions.

## Arize Phoenix

Open-source tracing + evaluation built on OpenTelemetry/OpenInference; single-container
self-host; strong at inspecting individual traces and running LLM-as-judge evals over them.
Framework-agnostic because it consumes OTel, so the Claude CLI's exporter feeds it directly.

**Fit: moderate.** Its differentiator is evals (scoring outputs), which matters if phase 2 grows a
"grade the review loop's reviews" ambition; for pure fleet health it duplicates what Langfuse or a
plain OTLP backend gives us. Integration effort: low (one container + the same env vars), but it
adds a second UI to operate for a capability we do not yet need.

## Helicone

MIT-licensed proxy/gateway: two config changes route LLM traffic through it and every request is
logged with cost, latency, and caching analytics. Supports Anthropic. Self-hostable.

**Fit: weak for us.** The Agent SDK talks to Anthropic through the CLI; interposing a gateway means
overriding the base URL for every session and putting a proxy in the critical path of all six loops
— a new single point of failure that the label-driven state machine does not need, to obtain data
(tokens, cost, latency) the SDK result stream and OTel metrics already provide. Integration effort
is technically low, but the operational risk-to-benefit ratio is the worst of the list.

## AgentOps

Agent-first observability (MIT, open dashboard + backend): session replay, time-travel debugging,
multi-agent workflow visualization, token/cost tracking, with integrations for CrewAI, AutoGen,
OpenAI Agents SDK, LangChain, etc.

**Fit: weak-moderate.** The replay ergonomics are exactly what a fleet of autonomous loops wants,
but its SDK is Python-first and framework-oriented; the Claude Agent SDK is not a first-class
integration, so we would be adapting via OTel anyway — at which point Langfuse/Phoenix serve the
same data with less friction. Watch it; do not build on it yet.

## ccusage + Claude Code Usage Monitor (local token accounting)

`npx ccusage` parses the Claude Code JSONL session logs already on disk — no account, no network —
and prints daily/monthly/per-session/5-hour-block cost with per-model and cache-token breakdowns;
`ccusage-graphs` adds an HTML/Grafana/SQLite layer, and `claude-monitor` gives live burn-rate
forecasting in a terminal. Because every One Loop iteration *is* a Claude Code session on this
machine, these tools audit the fleet's spend today with zero integration.

**Fit: immediate but shallow.** No traces and no tool-call visibility — but the 5-hour-block
framing targets subscription plans, which is exactly our constraint, so it is a useful independent
cross-check on the `quota_usage` ledger and the quota hook. Caveat: its blocks are reconstructed
from local transcript timestamps floored to the UTC hour, so they can be offset from Anthropic's
real window, and its cost figures are list-rate estimates that are not billed on a subscription.
Use it for relative burn, never as absolute limit proximity. Effort: none.

## Recommendation (ranked)

1. **Now (phase 1.5):** adopt `ccusage` as a zero-effort burn cross-check against the `quota_usage` ledger.
2. **Phase 2 backbone:** turn on the CLI's built-in OTel exporter fleet-wide; sink to **OpenObserve**
   (one binary on the stage server) — or to the existing **New Relic** account if we prefer zero new
   services.
3. **Phase 2 depth, when needed:** stand up **self-hosted Langfuse** fed by the same OTel emission
   for LLM-native trace inspection and per-loop cost dashboards.
4. **Later, only with an evals ambition:** Arize Phoenix.
5. **Not recommended:** Helicone (proxy in the critical path), AgentOps (Python/framework-first, no
   native Claude Agent SDK story).

## Sources

- [OpenObserve — Claude Agent SDK Observability with OpenTelemetry (2026)](https://openobserve.ai/blog/claude-agent-sdk-observability-opentelemetry/)
- [Claude Code Docs — Observability with OpenTelemetry](https://code.claude.com/docs/en/agent-sdk/observability)
- [SigNoz — Claude Agent SDK Monitoring & Observability](https://signoz.io/docs/claude-agent-monitoring/)
- [OpenObserve — Top Open Source LLM Observability Tools in 2026](https://openobserve.ai/blog/llm-observability-tools/)
- [lakeFS — LLM Observability Tools: 2026 Comparison](https://lakefs.io/blog/llm-observability-tools/)
- [Confident AI — Top 8 AI Agent Observability Platforms for 2026](https://www.confident-ai.com/knowledge-base/compare/best-ai-agent-observability-tools-2026)
- [Morph — AI Agent Observability Tools (2026): Open Source & OTel](https://www.morphllm.com/ai-agent-observability-tools)
- [Arize — 14 best AI agent observability tools in 2026](https://arize.com/blog/best-ai-observability-tools-for-autonomous-agents-in-2026/)
- [ccusage (GitHub)](https://github.com/ryoppippi/ccusage)
- [Torii — 5 Claude Code Usage Dashboards and Monitoring Tools for 2026](https://www.toriihq.com/articles/five-claude-code-usage-dashboards-and-monitoring-tools)
