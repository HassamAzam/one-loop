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
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

/** Repo root. ONE_LOOP_ROOT/ONELOOP_ROOT win so the same build runs from launchd/systemd. */
export const ROOT = process.env.ONE_LOOP_ROOT ?? process.env.ONELOOP_ROOT ?? resolve(HERE, '..');

export type LoopName =
  | 'pm' | 'designer' | 'devloop' | 'codereview' | 'qa' | 'automation' | 'orchestrator';

export const GITLAB_HOST = process.env.GITLAB_API_URL ?? 'https://gitlab.arbisoft.com/api/v4';
export const GITLAB_PROJECT = process.env.GITLAB_PROJECT ?? 'arbisoft/erp';

/**
 * COMPLETE session env — the TS SDK env option replaces, never merges.
 * Only PATH/HOME/LANG plus the ONELOOP_* role variables added per-session
 * by run-iteration.ts. No tokens, ever.
 */
export const BASE_ENV: Record<string, string> = {
  PATH: process.env.ONELOOP_SESSION_PATH
    ?? '/opt/homebrew/opt/node@20/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
  HOME: process.env.HOME ?? '',
  LANG: 'en_US.UTF-8',
};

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
export function mcpServersFor(_loop: LoopName) {
  const cmd = process.env.GITLAB_MCP_CMD ?? 'npx';
  const args = (process.env.GITLAB_MCP_ARGS ?? '-y @zereight/mcp-gitlab').split(/\s+/).filter(Boolean);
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
        GITLAB_TOKEN: process.env.GITLAB_TOKEN ?? '',
        GITLAB_PERSONAL_ACCESS_TOKEN: process.env.GITLAB_TOKEN ?? '',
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

export interface ModelsConfig {
  tiers: Record<string, string>;
  loops: Record<string, string>;
  overrides: Record<string, string>;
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
export const budgetsConfig = (): Record<string, number> => readJson('config/budgets.json');
export const skillMap = (): Record<string, string[]> => readJson('config/skill-map.json');

/** Resolve the model id for a loop + phase. Scans always ride the scan tier. */
export function resolveModel(loop: LoopName, phase: 'scan' | 'worker'): string {
  const cfg = modelsConfig();
  if (phase === 'scan') return cfg.tiers.scan;
  const override = cfg.overrides?.[loop];
  if (override && !override.startsWith('_')) return override;
  const tier = cfg.loops?.[loop] ?? 'heavy';
  return cfg.tiers[tier] ?? cfg.tiers.heavy;
}

/** Global daily cap in USD (config _total, overridable by env). */
export function dailyCapUsd(): number {
  const env = Number(process.env.ONELOOP_DAILY_CAP_USD);
  if (Number.isFinite(env) && env > 0) return env;
  const b = budgetsConfig();
  return Number(b._total) > 0 ? Number(b._total) : 25;
}

/** Per-loop daily budget in USD (null = unbudgeted). */
export function loopBudgetUsd(loop: LoopName): number | null {
  const b = budgetsConfig();
  return Number.isFinite(Number(b[loop])) ? Number(b[loop]) : null;
}
