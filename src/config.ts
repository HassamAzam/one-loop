/**
 * src/config.ts — shared configuration for the One Loop runtime.
 *
 * ROOT resolution, the scrubbed BASE_ENV handed to every agent session
 * (the TS Agent SDK `env` option REPLACES the subprocess environment, so
 * nothing from the supervisor — including tokens — leaks into sessions),
 * the GitLab MCP server definition, the structural read-only tool denylist,
 * and typed loaders for the JSON files under config/.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * Read an env var, treating BLANK as unset.
 *
 * `process.env.X ?? fallback` is wrong for .env files: dotenv sets a declared-
 * but-empty `X=` to '', which is not nullish, so the fallback never fires and
 * the caller silently gets ''. That is how `ONELOOP_SESSION_PATH=` (shipped
 * empty in .env.example, as optional overrides are) produced `PATH=''` for
 * every agent session and made the SDK fail with `spawn node ENOENT`.
 * Any optional override read with `??` has the same hazard — use this instead.
 */
export function envOr(name: string, fallback: string): string {
  const v = process.env[name];
  return typeof v === 'string' && v.trim() !== '' ? v : fallback;
}

/**
 * Like envOr, but for FILESYSTEM PATHS: also expands a leading `~`.
 *
 * A shell expands `~` before the process ever sees it; a value read from .env
 * never passes through a shell, so `ERP_REPO=~/Documents/erp` arrives as the
 * literal string and every execFileSync (which does not use a shell either)
 * fails with "cannot change to '~/Documents/erp'". Writing the path out in
 * full in .env also works — this just stops the obvious spelling from being
 * a trap.
 */
export function envPath(name: string, fallback: string): string {
  const v = envOr(name, fallback);
  if (v === '~') return homedir();
  return v.startsWith('~/') ? resolve(homedir(), v.slice(2)) : v;
}

/** Repo root. ONE_LOOP_ROOT/ONELOOP_ROOT win so the same build runs from launchd/systemd. */
export const ROOT = envOr('ONE_LOOP_ROOT', envOr('ONELOOP_ROOT', resolve(HERE, '..')));

export type LoopName =
  | 'pm' | 'designer' | 'devloop' | 'codereview' | 'qa' | 'automation' | 'orchestrator';

/**
 * Branch namespace for everything the fleet produces.
 *
 * Single source of truth, because it is referenced in two very different
 * places: worktrees.ts CREATES branches with it, and the loop PROMPTS tell
 * scanners what to look for. When the namespace moved from hassam/ to oneloop/
 * for bot attribution, the prompts kept saying hassam/ — so CodeReview
 * searched `hassam/ticket-<iid>-*`, never matched the fleet's own MRs, and
 * reported "found: []" while an open MR sat waiting. Interpolate this rather
 * than writing the prefix into a prompt by hand.
 */
export const BRANCH_PREFIX = envOr('ONELOOP_BRANCH_PREFIX', 'oneloop');

export const GITLAB_HOST = envOr('GITLAB_API_URL', 'https://gitlab.arbisoft.com/api/v4');
export const GITLAB_PROJECT = envOr('GITLAB_PROJECT', 'arbisoft/workstreamai');

// ------------------------------------------------------------ branch topology

/**
 * config/branching.json, typed. See that file for the reasoning; the short
 * version is that this repo's merge topology is now DATA, because it changed
 * once (erp: Minor->stage / Major->dev, human merges) and will change again
 * (sandbox: everything->dev, agents merge, dev->stage->master), and the rule
 * has to be identical in five places: the loop prompts, the worktree base, the
 * MR-target guard, the merge guard, and the docs.
 */
export interface Promotion { from: string; to: string; actor: string; auto: boolean }
export interface BranchingConfig {
  base: string;
  sizeRouting: boolean;
  protectedBranches: string[];
  promotions: Promotion[];
  ticketMerge: { actor: string; requiresLabel: string | null };
  deployGate: { enabled: boolean; ref: string };
}

const BRANCHING_DEFAULTS: BranchingConfig = {
  base: 'dev',
  sizeRouting: false,
  protectedBranches: ['dev', 'stage', 'master', 'main'],
  promotions: [
    { from: 'dev', to: 'stage', actor: 'devloop', auto: true },
    { from: 'stage', to: 'master', actor: 'devloop', auto: false },
  ],
  ticketMerge: { actor: 'devloop', requiresLabel: 'Ready to be Merged (Approved)' },
  deployGate: { enabled: true, ref: 'stage' },
};

let branchingCache: BranchingConfig | null = null;

export function branchingConfig(): BranchingConfig {
  if (branchingCache) return branchingCache;
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(readFileSync(resolve(ROOT, 'config/branching.json'), 'utf8')) as Record<string, unknown>;
  } catch { /* missing or hand-edited into invalid JSON — run on defaults */ }

  const strList = (v: unknown, d: string[]): string[] =>
    (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length ? v as string[] : d);
  /**
   * An explicitly declared EMPTY promotions array means "this fleet promotes
   * nothing", and must not be read as "the key is missing, use the defaults".
   * Those are opposite intentions and the fallback silently inverted one into
   * the other: `"promotions": []` still resolved to the built-in dev -> stage
   * auto edge, so a fleet configured to own one branch would have merged into
   * another one. Distinguish DECLARED from ABSENT, and only fall back on absent.
   */
  const promotionsDeclared = Array.isArray(raw.promotions);
  const promos = promotionsDeclared
    ? (raw.promotions as unknown[])
        .filter((p): p is Record<string, unknown> => !!p && typeof p === 'object')
        .filter((p) => typeof p.from === 'string' && typeof p.to === 'string')
        .map((p) => ({
          from: String(p.from), to: String(p.to),
          actor: typeof p.actor === 'string' ? p.actor : 'devloop',
          auto: p.auto !== false,
        }))
    : BRANCHING_DEFAULTS.promotions;

  const tm = (raw.ticketMerge ?? {}) as Record<string, unknown>;
  const dg = (raw.deployGate ?? {}) as Record<string, unknown>;

  const cfg: BranchingConfig = {
    base: envOr('ONELOOP_BASE_BRANCH', typeof raw.base === 'string' && raw.base ? raw.base : BRANCHING_DEFAULTS.base),
    sizeRouting: raw.sizeRouting === true,
    protectedBranches: strList(raw.protected, BRANCHING_DEFAULTS.protectedBranches),
    promotions: promotionsDeclared ? promos : BRANCHING_DEFAULTS.promotions,
    ticketMerge: {
      actor: typeof tm.actor === 'string' ? tm.actor : BRANCHING_DEFAULTS.ticketMerge.actor,
      requiresLabel: typeof tm.requiresLabel === 'string' && tm.requiresLabel
        ? tm.requiresLabel : null,
    },
    deployGate: {
      // Env wins so a run can be unblocked without editing tracked config.
      enabled: envOr('ONELOOP_QA_DEPLOY_GATE', '') === '0' ? false : dg.enabled !== false,
      ref: typeof dg.ref === 'string' && dg.ref ? dg.ref : BRANCHING_DEFAULTS.deployGate.ref,
    },
  };
  branchingCache = cfg;
  return cfg;
}

/** Branch every ticket branch is cut from, and every ticket MR targets. */
export const BASE_BRANCH = branchingConfig().base;

/** Human-readable promotion chain, e.g. "dev -> stage -> master". */
export function promotionChain(): string {
  const p = branchingConfig().promotions;
  return p.length ? [p[0].from, ...p.map((x) => x.to)].join(' -> ') : branchingConfig().base;
}

/**
 * URL of the deployed shadow-stage environment QA tests against. Deliberately
 * has no default: guessing one would have QA confidently testing the wrong app
 * and reporting green. Unset -> the QA prompt says so and the loop reports
 * BLOCKED instead of inventing a target.
 */
export const STAGE_URL = envOr('ONELOOP_STAGE_URL', '');

/**
 * COMPLETE session env — the TS SDK env option replaces, never merges.
 * Only PATH/HOME/LANG plus the ONELOOP_* role variables added per-session
 * by run-iteration.ts. No tokens, ever.
 *
 * AUTH: this fleet runs on a Claude Max subscription, so the session env must
 * carry NO metered-billing credential. ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN
 * / CLAUDE_CODE_USE_{BEDROCK,VERTEX,FOUNDRY} all outrank subscription OAuth in
 * Claude Code's credential order, and in headless (-p / SDK) mode a detected
 * API key is used silently with no prompt. Building the env from scratch (never
 * spreading process.env) is the structural guarantee; the delete loop below is
 * belt-and-braces in case someone later adds a spread. Note an EMPTY string is
 * NOT safe — it still occupies its precedence slot — so we delete the keys.
 *
 * The one auth var we DO forward is CLAUDE_CODE_OAUTH_TOKEN when present: it is
 * the documented subscription credential for scripted/headless runs
 * (`claude setup-token`). Without it, sessions fall back to the machine's
 * `claude login` keychain credential, which also bills to the subscription.
 * We never log or print either one.
 *
 * CLAUDE_CODE_DISABLE_1M_CONTEXT=1: the 1M-token context window is an
 * entitlement that consumes purchased usage credits even when subscription
 * allowance remains — a real charge. Off by default for the whole fleet;
 * set ONELOOP_ALLOW_1M_CONTEXT=1 to opt back in.
 */
/**
 * Which Claude Code to spawn.
 *
 * The SDK ships its OWN cli.js and spawns that by default. That build supports
 * metrics and logs telemetry but NOT traces: it has no
 * CLAUDE_CODE_ENHANCED_TELEMETRY_BETA at all (verified by string-searching both
 * artefacts — the installed binary has it, the bundled 11MB cli.js does not).
 * So with the SDK default, every OTel var is set correctly, the receiver is
 * healthy, and not one span is ever emitted — a silent no-op with no error
 * anywhere, which cost a full debugging session to localise.
 *
 * Pointing pathToClaudeCodeExecutable at the INSTALLED binary fixes it. The SDK
 * treats a path with no .js extension as a native binary and execs it directly.
 *
 * Two consequences to be aware of:
 *  - Version skew. The SDK (0.1.77) then drives whatever CLI is installed. That
 *    is the normal arrangement for the CLI, but it is a coupling this repo now
 *    depends on, so ONELOOP_CLAUDE_BINARY=off restores the bundled cli.js if a
 *    future CLI breaks the stream protocol.
 *  - The native binary resolves the login credential through the macOS
 *    keychain, which needs the user identity that BASE_ENV strips. See
 *    IDENTITY_VARS below — without them the session dies with "Not logged in".
 *
 * Returns undefined when no override applies, letting the SDK use its default.
 */
export function claudeExecutablePath(): string | undefined {
  const setting = envOr('ONELOOP_CLAUDE_BINARY', 'auto');
  if (setting === 'off') return undefined;                 // deliberate opt-out
  if (setting !== 'auto') return setting;                  // explicit path wins

  // Auto-detect: prefer whatever `claude` on PATH resolves to, as long as it is
  // a real binary rather than a .js shim.
  try {
    const which = execFileSync('sh', ['-c', 'command -v claude'], { encoding: 'utf8' }).trim();
    if (which && !which.endsWith('.js')) {
      const real = realpathSync(which);
      if (!real.endsWith('.js')) return real;
    }
  } catch { /* not on PATH — fall through to the SDK default */ }
  return undefined;
}

/**
 * User identity the macOS keychain lookup needs. Not secrets — just who the
 * process is running as. Omitting them is what made the native binary report
 * "Not logged in" despite a perfectly good `claude login`.
 */
const IDENTITY_VARS = ['USER', 'LOGNAME', 'SHELL', 'TMPDIR'] as const;

const AUTH_VARS_NEVER_FORWARDED = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
] as const;

/**
 * Which LLM provider the fleet runs against. 'claude' is the default and keeps
 * every existing guardrail intact (subscription auth, stripped billing vars).
 * 'litellm' routes the SDK through an Anthropic-format proxy — we deliberately
 * FORWARD ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN in that mode, which is
 * exactly what the AUTH_VARS_NEVER_FORWARDED list forbids in claude mode.
 * This is by design and mode-scoped: an accidental key in claude mode still
 * gets deleted, and litellm mode has no subscription to protect.
 */
export type Provider = 'claude' | 'litellm';
export function provider(): Provider {
  const p = envOr('ONELOOP_PROVIDER', 'claude').toLowerCase();
  return p === 'litellm' ? 'litellm' : 'claude';
}

/**
 * PATH for agent sessions, derived from THIS process rather than hardcoded.
 *
 * The session env replaces (never merges) the subprocess environment, so PATH
 * has to be supplied explicitly — and the SDK spawns the Claude Code CLI as
 * `node <cli.js>`, resolved through that PATH. A literal
 * `/opt/homebrew/opt/node@20/bin:...` default only works on Homebrew/Apple
 * Silicon; on an Intel Mac, on Linux, or under nvm it yields a PATH with no
 * node and every session dies with `spawn node ENOENT` — a failure whose cause
 * is nowhere near its symptom.
 *
 * So: start from the supervisor's own PATH (whatever made *this* process work),
 * and guarantee the directory holding the running node binary is on it. Set
 * ONELOOP_SESSION_PATH to override when you deliberately want sessions to see
 * a narrower PATH than the supervisor.
 */
// ------------------------------------------------------------- OpenTelemetry

/**
 * config/otel.json, typed. Everything here is data on purpose: the whole point
 * of emitting STANDARD OTLP is that repointing the fleet at Laminar, Jaeger or
 * a Grafana Alloy collector — or switching telemetry off entirely — is an edit
 * to a JSON file, never a code change.
 */
export interface OtelConfig {
  enabled: boolean;
  endpoint: string;
  protocol: string;
  serviceName: string;
  exporters: { traces: string; metrics: string; logs: string };
  logToolDetails: boolean;
  /** PRIVACY: both default OFF — they put prompt/response TEXT into spans. */
  logUserPrompts: boolean;
  logAssistantResponses: boolean;
  metricExportIntervalMs: number;
  logsExportIntervalMs: number;
  spanScheduleDelayMs: number;
  exporterTimeoutMs: number;
  resourceAttributes: Record<string, string>;
}

const OTEL_DEFAULTS: OtelConfig = {
  enabled: true,
  endpoint: 'http://127.0.0.1:5050/otlp',
  protocol: 'http/json',
  serviceName: 'one-loop',
  exporters: { traces: 'otlp', metrics: 'otlp', logs: 'otlp' },
  logToolDetails: true,
  logUserPrompts: false,
  logAssistantResponses: false,
  metricExportIntervalMs: 10_000,
  logsExportIntervalMs: 10_000,
  spanScheduleDelayMs: 2_000,
  exporterTimeoutMs: 5_000,
  resourceAttributes: {},
};

/**
 * Spans carry tool arguments, file paths and (if the prompt flags were ever
 * turned on) model-written text. None of that may leave this machine, so a
 * non-loopback endpoint is refused rather than silently honoured. Deliberately
 * a DOWNGRADE, not a throw: observability must never be able to stop the fleet.
 */
function isLoopbackEndpoint(endpoint: string): boolean {
  try {
    const h = new URL(endpoint).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.startsWith('127.');
  } catch {
    return false;
  }
}

let otelCache: OtelConfig | null = null;

/** config/otel.json with defaults + env overrides. Missing/broken file → defaults. */
export function otelConfig(): OtelConfig {
  if (otelCache) return otelCache;
  let raw: Partial<OtelConfig> = {};
  try {
    raw = JSON.parse(readFileSync(resolve(ROOT, 'config/otel.json'), 'utf8')) as Partial<OtelConfig>;
  } catch { /* no file yet, or hand-edited into invalid JSON — run on defaults */ }

  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : d);
  const num = (v: unknown, d: number) =>
    (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);

  const cfg: OtelConfig = {
    enabled: bool(raw.enabled, OTEL_DEFAULTS.enabled),
    endpoint: str(raw.endpoint, OTEL_DEFAULTS.endpoint),
    protocol: str(raw.protocol, OTEL_DEFAULTS.protocol),
    serviceName: str(raw.serviceName, OTEL_DEFAULTS.serviceName),
    exporters: {
      traces: str(raw.exporters?.traces, OTEL_DEFAULTS.exporters.traces),
      metrics: str(raw.exporters?.metrics, OTEL_DEFAULTS.exporters.metrics),
      logs: str(raw.exporters?.logs, OTEL_DEFAULTS.exporters.logs),
    },
    logToolDetails: bool(raw.logToolDetails, OTEL_DEFAULTS.logToolDetails),
    logUserPrompts: bool(raw.logUserPrompts, OTEL_DEFAULTS.logUserPrompts),
    logAssistantResponses: bool(raw.logAssistantResponses, OTEL_DEFAULTS.logAssistantResponses),
    metricExportIntervalMs: num(raw.metricExportIntervalMs, OTEL_DEFAULTS.metricExportIntervalMs),
    logsExportIntervalMs: num(raw.logsExportIntervalMs, OTEL_DEFAULTS.logsExportIntervalMs),
    spanScheduleDelayMs: num(raw.spanScheduleDelayMs, OTEL_DEFAULTS.spanScheduleDelayMs),
    exporterTimeoutMs: num(raw.exporterTimeoutMs, OTEL_DEFAULTS.exporterTimeoutMs),
    resourceAttributes: {},
  };
  if (raw.resourceAttributes && typeof raw.resourceAttributes === 'object') {
    for (const [k, v] of Object.entries(raw.resourceAttributes)) {
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
        cfg.resourceAttributes[k] = String(v);
      }
    }
  }

  // Env wins over the file so telemetry can be killed or repointed for one run
  // (`ONELOOP_OTEL=0 npm run supervisor`) without editing tracked config.
  const flag = envOr('ONELOOP_OTEL', '').toLowerCase();
  if (flag === '0' || flag === 'false' || flag === 'off') cfg.enabled = false;
  if (flag === '1' || flag === 'true' || flag === 'on') cfg.enabled = true;
  cfg.endpoint = envOr('ONELOOP_OTEL_ENDPOINT', cfg.endpoint);

  if (cfg.enabled && !isLoopbackEndpoint(cfg.endpoint) && envOr('ONELOOP_OTEL_ALLOW_REMOTE', '') !== '1') {
    console.warn(
      `[otel] endpoint ${cfg.endpoint} is not loopback — telemetry DISABLED. ` +
      'Spans carry tool arguments and file paths; set ONELOOP_OTEL_ALLOW_REMOTE=1 only if ' +
      'you genuinely intend to ship them off this machine.',
    );
    cfg.enabled = false;
  }

  otelCache = cfg;
  return cfg;
}

export const otelEnabled = (): boolean => otelConfig().enabled;

/**
 * Fleet-wide telemetry variables for the session env.
 *
 * These are CONSTANTS for every session, so they belong in BASE_ENV. The
 * per-spawn half — OTEL_RESOURCE_ATTRIBUTES carrying loop identity — is built
 * in src/lib/loopid.ts and merged in run-iteration.ts, because it changes on
 * every spawn. Empty object when disabled: the session then sees no OTEL_* at
 * all and behaves exactly as it did before this existed.
 */
export function otelEnv(): Record<string, string> {
  const c = otelConfig();
  if (!c.enabled) return {};
  const e: Record<string, string> = {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    // REQUIRED for traces/spans — without it you get metrics and logs only,
    // and the interaction -> tool -> subagent tree never appears.
    CLAUDE_CODE_ENHANCED_TELEMETRY_BETA: '1',
    OTEL_TRACES_EXPORTER: c.exporters.traces,
    OTEL_METRICS_EXPORTER: c.exporters.metrics,
    OTEL_LOGS_EXPORTER: c.exporters.logs,
    OTEL_EXPORTER_OTLP_PROTOCOL: c.protocol,
    OTEL_EXPORTER_OTLP_ENDPOINT: c.endpoint,
    OTEL_SERVICE_NAME: c.serviceName,
  };
  // Tool/subagent METADATA on spans (names, subagent_type) — not prompt text.
  if (c.logToolDetails) e.OTEL_LOG_TOOL_DETAILS = '1';
  // Prompt/response TEXT. Off by default; see the privacy comment in
  // config/otel.json before ever turning these on.
  if (c.logUserPrompts) e.OTEL_LOG_USER_PROMPTS = '1';
  if (c.logAssistantResponses) e.OTEL_LOG_ASSISTANT_RESPONSES = '1';
  if (c.metricExportIntervalMs > 0) e.OTEL_METRIC_EXPORT_INTERVAL = String(c.metricExportIntervalMs);
  if (c.logsExportIntervalMs > 0) e.OTEL_LOGS_EXPORT_INTERVAL = String(c.logsExportIntervalMs);
  if (c.spanScheduleDelayMs > 0) e.OTEL_BSP_SCHEDULE_DELAY = String(c.spanScheduleDelayMs);
  if (c.exporterTimeoutMs > 0) e.OTEL_EXPORTER_OTLP_TIMEOUT = String(c.exporterTimeoutMs);
  return e;
}

function defaultSessionPath(): string {
  const parts = (process.env.PATH ?? '').split(':').filter(Boolean);
  const nodeDir = dirname(process.execPath);
  if (nodeDir && !parts.includes(nodeDir)) parts.unshift(nodeDir);
  for (const fallback of ['/usr/local/bin', '/usr/bin', '/bin']) {
    if (!parts.includes(fallback)) parts.push(fallback);
  }
  return parts.join(':');
}

function buildBaseEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: envOr('ONELOOP_SESSION_PATH', defaultSessionPath()),
    HOME: process.env.HOME ?? '',
    LANG: 'en_US.UTF-8',
  };
  // Identity for the keychain lookup — see IDENTITY_VARS. Never a secret.
  for (const v of IDENTITY_VARS) {
    const val = process.env[v];
    if (typeof val === 'string' && val !== '') env[v] = val;
  }
  if (process.env.ONELOOP_ALLOW_1M_CONTEXT !== '1') env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';

  // Telemetry. Added HERE, above the litellm early-return, because this env
  // REPLACES the subprocess environment: an OTEL_* variable exported in the
  // supervisor's shell reaches the session only if it is written in this
  // object. Both providers get it — the collector is local either way.
  Object.assign(env, otelEnv());

  if (provider() === 'litellm') {
    const base = envOr('LITELLM_BASE_URL', 'https://litellm.arbisoft.com');
    const key = envOr('LITELLM_API_KEY', '');
    if (!key) throw new Error(
      'ONELOOP_PROVIDER=litellm but LITELLM_API_KEY is unset. Put it in .env.');
    // Use ANTHROPIC_API_KEY (not AUTH_TOKEN) because settingSources: ['user']
    // loads ~/.claude/.credentials.json — its OAuth outranks AUTH_TOKEN in the
    // running CLI version, so the fleet silently hit api.anthropic.com and
    // burned the Max quota. API_KEY sits above the OAuth file in precedence,
    // so it wins even with settingSources mounted. Verified 2026-08-11 by
    // running `claude -p` in a scrubbed env against groq/openai/gpt-oss-120b.
    env.ANTHROPIC_BASE_URL = base;
    env.ANTHROPIC_API_KEY = key;
    return env;
  }

  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  if (typeof oauth === 'string' && oauth.trim() !== '') env.CLAUDE_CODE_OAUTH_TOKEN = oauth;
  for (const v of AUTH_VARS_NEVER_FORWARDED) delete env[v];
  return env;
}

export const BASE_ENV: Record<string, string> = buildBaseEnv();

/**
 * MCP servers mounted into agent sessions. GitLab only — deliberately no
 * Slack server: a prompt-injected agent must have no way to post anywhere.
 *
 * STUB TO VERIFY: the command/args below default to the common community
 * GitLab MCP server. Before first run, copy the exact command/args that
 * `claude mcp get gitlab` prints into GITLAB_MCP_CMD / GITLAB_MCP_ARGS
 * (space-separated) in .env so the sessions use the identical server that
 * interactive Claude Code uses on this Mac.
 */
/**
 * The GitLab credential a given loop acts under.
 *
 * One shared token makes every artefact on the board look like the same actor:
 * a review comment, a QA failure note and an MR would all read as `oneloop-dev`,
 * which destroys the one thing the persona split exists to give you — being able
 * to tell at a glance WHICH agent did a thing. Each loop may therefore have its
 * own project access token (its own bot user), falling back to GITLAB_TOKEN so a
 * partially-configured fleet still runs rather than failing closed.
 *
 * Attribution is not the only reason. Roles can differ too: devloop needs
 * Developer to push branches and open MRs, whereas review and qa only comment
 * and swap labels, so they can hold a weaker token. And a token that starts
 * misbehaving can be revoked for one loop without stopping the others.
 */
export function gitlabTokenFor(loop: LoopName): string {
  const perLoop: Partial<Record<LoopName, string>> = {
    devloop: 'GITLAB_TOKEN_DEV',
    codereview: 'GITLAB_TOKEN_REVIEW',
    qa: 'GITLAB_TOKEN_QA',
    designer: 'GITLAB_TOKEN_DESIGNER',
    pm: 'GITLAB_TOKEN_PM',
    automation: 'GITLAB_TOKEN_AUTOMATION',
    orchestrator: 'GITLAB_TOKEN_MONITOR',
  };
  const key = perLoop[loop];
  return (key ? envOr(key, '') : '') || envOr('GITLAB_TOKEN', '');
}

export function mcpServersFor(loop: LoopName) {
  const cmd = envOr('GITLAB_MCP_CMD', 'npx');
  const args = envOr('GITLAB_MCP_ARGS', '-y @zereight/mcp-gitlab').split(/\s+/).filter(Boolean);
  const token = gitlabTokenFor(loop);
  return {
    gitlab: {
      type: 'stdio' as const,
      command: cmd,
      args,
      env: {
        PATH: BASE_ENV.PATH,
        HOME: BASE_ENV.HOME,
        GITLAB_API_URL: GITLAB_HOST,
        // Both names covered: different GitLab MCP servers read different vars.
        GITLAB_TOKEN: token,
        GITLAB_PERSONAL_ACCESS_TOKEN: token,
      },
    },
  };
}

/**
 * Structural read-only for scans + orchestrator: disallowedTools removes the
 * tool definition from the request entirely — the model never sees it.
 * (allowedTools alone would only be an auto-approve list.)
 */
export const READONLY_DISALLOWED = [
  'Bash', 'Write', 'Edit', 'NotebookEdit', 'WebFetch',
  'mcp__gitlab__create_*', 'mcp__gitlab__update_*', 'mcp__gitlab__delete_*',
  'mcp__gitlab__merge_*', 'mcp__gitlab__push_*', 'mcp__gitlab__protect_*',
  'mcp__gitlab__unprotect_*', 'mcp__gitlab__approve_*', 'mcp__gitlab__unapprove_*',
  'mcp__gitlab__publish_*', 'mcp__gitlab__resolve_*', 'mcp__gitlab__fork_*',
  'mcp__gitlab__upload_*', 'mcp__gitlab__mark_*',
];

// ---------------------------------------------------------------- config JSON

function readJson<T>(rel: string): T {
  return JSON.parse(readFileSync(resolve(ROOT, rel), 'utf8')) as T;
}

export interface ModelsBlock {
  tiers: Record<string, string>;
  loops: Record<string, string>;
  overrides: Record<string, string>;
}
export interface ModelsConfig extends ModelsBlock {
  providers?: Partial<Record<Provider, ModelsBlock>>;
}
export interface LabelsConfig {
  closedSet: string[];
  machineSwapSet: string[];
  designTag: string;
  needsDiscussionTag: string;
  allowDesignSwap: boolean;
  markers: string[];
  permanent: string[];
  transitions: Record<string, { role: string; remove: string[]; add: string[] }>;
  humanOnly: { remove: string[]; add: string[] }[];
}

export const modelsConfig = (): ModelsConfig => readJson<ModelsConfig>('config/models.json');
export const labelsConfig = (): LabelsConfig => readJson<LabelsConfig>('config/labels.json');
/** config/budgets.json — QUOTA budget (tokens/windows). Parsed by src/lib/quota.ts. */
export const budgetsConfig = (): Record<string, unknown> => readJson('config/budgets.json');
export const skillMap = (): Record<string, string[]> => readJson('config/skill-map.json');

/**
 * Resolve the model id for a loop + phase. Scans always ride the scan tier.
 *
 * When `providers.<name>` exists in models.json it wins for that provider;
 * otherwise the top-level tiers/loops/overrides act as the shared fallback.
 * Keeps the file readable for a claude-only user and lets a litellm user
 * declare a completely different set of ids in the same file.
 */
export function resolveModel(loop: LoopName, phase: 'scan' | 'worker'): string {
  const cfg = modelsConfig();
  const p = provider();
  const block: ModelsBlock = cfg.providers?.[p] ?? cfg;
  if (phase === 'scan') return block.tiers.scan;
  const override = block.overrides?.[loop];
  if (override && !override.startsWith('_')) return override;
  const tier = block.loops?.[loop] ?? 'heavy';
  return block.tiers[tier] ?? block.tiers.heavy;
}

/**
 * ESTIMATE ONLY. On a Max/Pro subscription this is not a bill and gates
 * nothing — `total_cost_usd` is computed locally from token counts at API
 * list rates and, per Anthropic, "isn't relevant for billing purposes" for
 * subscribers. Kept solely so the dashboard can render a familiar secondary
 * figure. The real gate is src/lib/quota.ts.
 */
export function usdEstimateCap(): number {
  const b = budgetsConfig();
  const v = Number(b.usd_cap_estimate);
  return Number.isFinite(v) && v > 0 ? v : 40;
}
