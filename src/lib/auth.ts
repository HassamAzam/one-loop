/**
 * src/lib/auth.ts — make "this fleet bills to the subscription" explicit.
 *
 * The Agent SDK spawns the Claude Code binary, so it inherits Claude Code's
 * credential precedence (first match wins):
 *   1. CLAUDE_CODE_USE_BEDROCK / _VERTEX / _FOUNDRY  -> cloud provider
 *   2. ANTHROPIC_AUTH_TOKEN                          -> Bearer, not the sub
 *   3. ANTHROPIC_API_KEY                             -> METERED API BILLING
 *   4. apiKeyHelper (settings.json)                  -> whatever it prints
 *   5. CLAUDE_CODE_OAUTH_TOKEN                       -> subscription
 *   6. /login OAuth credentials (macOS Keychain)     -> subscription
 *
 * The failure mode that actually costs money: a stray ANTHROPIC_API_KEY. In
 * interactive mode Claude Code asks before using a detected key; in headless
 * (-p / SDK) mode the docs are explicit that "the key is always used when
 * present" — no prompt, no warning. On a Max subscription that silently turns
 * a free-at-the-margin fleet into a metered API bill.
 *
 * Our defence is structural: src/config.ts builds the session env from
 * scratch (the SDK `env` option REPLACES rather than merges), so no auth var
 * can leak in by accident. This module is the loud second line: it inspects
 * the SUPERVISOR's own environment and settings and shouts before anything
 * spawns.
 *
 * Nothing here ever reads, prints, or logs a credential VALUE — only whether
 * a name is set.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Vars that would divert billing away from the subscription. */
export const BILLING_DIVERTING_VARS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const;

export interface AuthReport {
  ok: boolean;
  billsToSubscription: boolean;
  /** Names only — never values. Empty string counts as SET: an empty
   *  ANTHROPIC_API_KEY still occupies its precedence slot. */
  divertingVars: string[];
  apiKeyHelperIn: string[];
  hasOauthToken: boolean;
  hasLoginCredential: boolean;
  warnings: string[];
}

function settingsFilesInScope(): string[] {
  // settingSources: ['user'] in run-iteration.ts means ~/.claude/settings*.json
  // IS loaded into every fleet session — including any apiKeyHelper in it.
  const dir = join(homedir(), '.claude');
  return [join(dir, 'settings.json'), join(dir, 'settings.local.json')]
    .filter((p) => existsSync(p));
}

function hasApiKeyHelper(file: string): boolean {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    return typeof j?.apiKeyHelper === 'string' && j.apiKeyHelper.trim() !== '';
  } catch {
    return false;
  }
}

/**
 * Is there a subscription credential to use at all? Either an explicit
 * CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`, valid one year) or a
 * live `claude login`. The login credential lives in the macOS Keychain; we
 * deliberately do NOT invoke `security` (that risks a keychain prompt and
 * would touch the secret). ~/.claude.json carrying an `oauthAccount` object
 * is the observable, secret-free proxy for "this machine is logged in".
 */
function detectLogin(): boolean {
  try {
    const p = join(homedir(), '.claude.json');
    if (existsSync(p)) {
      const j = JSON.parse(readFileSync(p, 'utf8'));
      if (j && typeof j.oauthAccount === 'object' && j.oauthAccount) return true;
    }
  } catch { /* fall through */ }
  return existsSync(join(homedir(), '.claude', '.credentials.json'));
}

export function checkAuth(env: NodeJS.ProcessEnv = process.env): AuthReport {
  const divertingVars = BILLING_DIVERTING_VARS.filter((v) => v in env);
  const apiKeyHelperIn = settingsFilesInScope().filter(hasApiKeyHelper);
  const hasOauthToken = typeof env.CLAUDE_CODE_OAUTH_TOKEN === 'string'
    && env.CLAUDE_CODE_OAUTH_TOKEN.trim() !== '';
  const hasLoginCredential = detectLogin();

  const warnings: string[] = [];
  if (divertingVars.includes('ANTHROPIC_API_KEY')) {
    warnings.push(
      'ANTHROPIC_API_KEY is set in the supervisor environment. Headless/SDK sessions ' +
      'NEVER prompt about a detected key — they just use it, which bills to metered ' +
      'API pricing instead of your Max subscription. One Loop does not forward it to ' +
      'sessions, but unset it anyway so nothing else picks it up: `unset ANTHROPIC_API_KEY` ' +
      '(delete the var — an EMPTY value still wins its precedence slot).');
  }
  for (const v of divertingVars.filter((x) => x !== 'ANTHROPIC_API_KEY')) {
    warnings.push(`${v} is set — it outranks subscription OAuth in Claude Code's credential ` +
      'order. One Loop strips it from session env; unset it at the source to be safe.');
  }
  for (const f of apiKeyHelperIn) {
    warnings.push(`apiKeyHelper is configured in ${f}. Fleet sessions load user settings ` +
      '(settingSources: ["user"]), so that helper WILL run and can override subscription auth.');
  }
  if (!hasOauthToken && !hasLoginCredential) {
    warnings.push('No subscription credential found: neither CLAUDE_CODE_OAUTH_TOKEN nor a ' +
      '`claude login` session on this machine. Run `claude login` (interactive) or ' +
      '`claude setup-token` and put CLAUDE_CODE_OAUTH_TOKEN in .env, or sessions will fail to auth.');
  }

  const billsToSubscription = divertingVars.length === 0 && apiKeyHelperIn.length === 0
    && (hasOauthToken || hasLoginCredential);
  return {
    ok: warnings.length === 0,
    billsToSubscription,
    divertingVars: [...divertingVars],
    apiKeyHelperIn,
    hasOauthToken,
    hasLoginCredential,
    warnings,
  };
}

/** Startup banner. Loud and unmissable when something would divert billing. */
export function reportAuth(report: AuthReport = checkAuth()): AuthReport {
  // Litellm mode has no Claude subscription to protect. Print a distinct banner
  // and skip the whole subscription warning tree — those messages ("unset
  // ANTHROPIC_AUTH_TOKEN") are actively wrong when the user opted into it.
  const providerMode = (process.env.ONELOOP_PROVIDER || 'claude').toLowerCase();
  if (providerMode === 'litellm') {
    const base = process.env.LITELLM_BASE_URL || 'https://litellm.arbisoft.com';
    const keySet = typeof process.env.LITELLM_API_KEY === 'string'
      && process.env.LITELLM_API_KEY.trim() !== '';
    console.log(`[auth] litellm mode — sessions route through ${base} ` +
      `(LITELLM_API_KEY: ${keySet ? 'set' : 'MISSING'}). Subscription checks skipped.`);
    if (!keySet) console.error('[auth] LITELLM_API_KEY is empty; sessions will fail to auth.');
    return report;
  }

  if (report.billsToSubscription) {
    console.log('[auth] subscription auth OK — sessions bill to your Claude plan ' +
      `(${report.hasOauthToken ? 'CLAUDE_CODE_OAUTH_TOKEN' : 'claude login'}), no API key in play.`);
    return report;
  }
  const bar = '='.repeat(78);
  console.error(`\n${bar}\n[auth] !!! ONE LOOP MAY NOT BE RUNNING ON YOUR SUBSCRIPTION !!!\n${bar}`);
  for (const w of report.warnings) console.error(`[auth]  * ${w}`);
  console.error(`[auth] Verify with \`claude /status\` in an interactive session: it shows a ` +
    '"Login method" row for the subscription and an "API key" row when a key is in use.');
  console.error(`${bar}\n`);
  return report;
}
