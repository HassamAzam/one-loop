/**
 * src/config.ts — shared configuration for the One Loop runtime.
 *
 * ROOT resolution, the scrubbed BASE_ENV handed to every agent session
 * (the TS Agent SDK `env` option REPLACES the subprocess environment, so
 * nothing from the supervisor — including tokens — leaks into sessions),
 * the GitLab MCP server definition, the structural read-only tool denylist,
 * and typed loaders for the JSON files under config/.
 */
import { readFileSync } from 'node:fs';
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
export const GITLAB_PROJECT = envOr('GITLAB_PROJECT', 'arbisoft/erp');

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
  if (process.env.ONELOOP_ALLOW_1M_CONTEXT !== '1') env.CLAUDE_CODE_DISABLE_1M_CONTEXT = '1';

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
