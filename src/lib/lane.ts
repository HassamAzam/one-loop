/**
 * src/lib/lane.ts — which fleet am I, and which tickets are mine?
 *
 * Two fleets run the same agents and skills against the SAME GitLab project,
 * differing only in orchestration. That shared project is the problem this
 * module exists to solve.
 *
 * A loop scan asks GitLab for `["Selected For Development", "AI"]` across the
 * whole project. It has no way to tell that a particular ticket was handed to
 * the other fleet — so if both are up, the loop lane cheerfully claims a ticket
 * the agentic lane is mid-run on, cuts a branch from its own base, and opens a
 * competing MR into a different branch. Nothing in the label machine or the git
 * guard stops that: both fleets are, as far as those are concerned, correct.
 *
 * So every ticket carries a LANE TAG, and a fleet only ever touches its own.
 * The tag sits outside the workflow state machine (like 'AI', it is a marker,
 * never swapped), and is enforced in two places:
 *
 *   - the scan prompts, which filter on it, so the wrong tickets are never
 *     even offered to a worker; and
 *   - hooks/lane-guard.js, which denies the mutation outright. The prompt is
 *     the optimisation, the hook is the guarantee — a prompt can be ignored by
 *     a model having a bad day, and this repo's whole design says the hook
 *     layer is where policy actually lives.
 *
 * `slack: false` is the other per-lane switch. Both fleets can share one .env,
 * so Slack credentials are present in both; whether a fleet SPEAKS is a
 * property of the fleet, not of the environment, and belongs here.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ROOT, envOr } from '../config.js';

export interface LaneConfig {
  /** Fleet id: 'loop' | 'agentic'. Used in logs, locks and attribution. */
  name: string;
  /** GitLab label marking a ticket as belonging to THIS fleet. */
  tag: string;
  /** Every other fleet's tag. A ticket carrying one of these is not ours. */
  foreignTags: string[];
  /** May this fleet post to Slack at all? */
  slack: boolean;
  /** Human-readable one-liner, echoed at startup so a mis-set lane is obvious. */
  description: string;
}

const DEFAULTS: LaneConfig = {
  name: 'loop',
  tag: 'Loop',
  foreignTags: ['Agentic'],
  slack: true,
  description: 'polling loops; tickets arrive by label',
};

let cache: LaneConfig | null = null;

export function lane(): LaneConfig {
  if (cache) return cache;
  let raw: Partial<LaneConfig> = {};
  try {
    raw = JSON.parse(readFileSync(resolve(ROOT, 'config/lane.json'), 'utf8')) as Partial<LaneConfig>;
  } catch { /* absent or invalid — run as the loop lane, which is the safe default */ }
  const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim() : d);
  cache = {
    name: str(raw.name, DEFAULTS.name),
    tag: str(raw.tag, DEFAULTS.tag),
    foreignTags: Array.isArray(raw.foreignTags)
      ? raw.foreignTags.filter((t): t is string => typeof t === 'string' && !!t.trim())
      : DEFAULTS.foreignTags,
    // Env can only turn Slack OFF, never on: a fleet configured silent must not
    // start talking because a shared .env happens to carry tokens.
    slack: raw.slack !== false && envOr('ONELOOP_SLACK', '').toLowerCase() !== 'off',
    description: str(raw.description, DEFAULTS.description),
  };
  return cache;
}

export const laneTag = (): string => lane().tag;
export const laneName = (): string => lane().name;
export const slackEnabled = (): boolean => lane().slack;

/** Is this ticket ours? Requires our tag AND the absence of every foreign tag. */
export function ownsTicket(labels: Iterable<string>): { ok: boolean; why: string } {
  const l = lane();
  const set = new Set(labels);
  const foreign = l.foreignTags.filter((t) => set.has(t));
  if (foreign.length) {
    return { ok: false, why: `carries another fleet's tag ${JSON.stringify(foreign)}` };
  }
  if (!set.has(l.tag)) {
    return { ok: false, why: `does not carry this fleet's tag '${l.tag}'` };
  }
  return { ok: true, why: `tagged '${l.tag}'` };
}

/**
 * The clause appended to every scan prompt. Generated rather than written into
 * each loop file so the two fleets cannot drift on the one rule that keeps them
 * apart — the same reason BRANCH_PREFIX is interpolated rather than typed out.
 */
export function laneScanClause(): string {
  const l = lane();
  const foreign = l.foreignTags.length
    ? ` Skip any ticket carrying ${l.foreignTags.map((t) => `'${t}'`).join(' or ')} — ` +
      'those belong to the other fleet and are being worked right now; touching one ' +
      'produces a competing branch and a competing MR on the same ticket.'
    : '';
  return `\nLANE FILTER (applies to EVERY query above, without exception): this fleet only ` +
    `handles tickets labelled '${l.tag}'. Add '${l.tag}' to the labels of every list_issues ` +
    `call you make.${foreign} If a query returns a ticket without '${l.tag}', drop it from ` +
    'your output — a guard will deny the work anyway, and the wasted worker session is ' +
    'charged to the same subscription window as real work.';
}
