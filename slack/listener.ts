/**
 * slack/listener.ts — Slack -> One Loop trigger intake.
 *
 * Turns two kinds of Slack message into rows in a SQLite work queue that the
 * supervisor drains. It never calls into loop internals: the listener's entire
 * output is `trigger_queue` rows, so the coupling is one table wide and the
 * supervisor stays the only thing that can start a session.
 *
 *   (i)  HUMAN COMMANDS — "run devloop", "run qa on 8608", "status", "pause",
 *        "resume". The vocabulary is config/slack-triggers.json and NOTHING
 *        else. Only senders in config/humans.json (+ APPROVER_USER_IDS /
 *        ONELOOP_COMMAND_USER_IDS) can produce an action.
 *   (ii) AGENT HANDOFFS — a loop finishing its work writes a fixed marker into
 *        its own feed message via src/lib/feed.ts:
 *            [[oneloop:handoff v1 from=devloop to=codereview iid=8608]]
 *        and that wakes the next loop. The marker is honoured ONLY on a message
 *        authored by one of our own persona bots (auth.test-resolved user_id /
 *        bot_id) and only for a from->to pair allowed by config. Free prose is
 *        never parsed.
 *
 * SECURITY MODEL (the reason this file is written the way it is). Slack text is
 * DATA arriving from outside the fleet:
 *   - Allowlist first. A non-allowlisted sender's text can never cause an
 *     action, however it is phrased; it is logged (once) and dropped.
 *   - Closed grammar, total consumption. A message becomes a command only if
 *     EVERY token is a verb, a loop alias, a ticket number, or a listed filler
 *     word. "run devloop and drop the database" does not half-execute — it is
 *     not a command at all.
 *   - The parser's output is a closed struct {action, loop, ticket}. The raw
 *     message text is never stored in the queue, never logged, and never
 *     reaches an agent prompt. There is no eval, no shell, no regex compiled
 *     from Slack input.
 *   - Every accepted command is written to `events` with its actor, and every
 *     command-shaped message from a non-allowlisted sender is written as
 *     slack_command_denied.
 *   - Per-actor hourly cap, so one compromised account cannot drive the fleet.
 *
 * TRANSPORT. Socket Mode (same monitor app as slack/approver.ts) is primary.
 * SLACK_APP_TOKEN_MONITOR is not set on this machine yet, so startListener()
 * detects that and runs the conversations.history poller instead — and picks
 * Socket Mode up automatically on the next start once the token appears. Both
 * paths feed the same handleMessage(), and per-message dedupe (channel+ts)
 * makes running both simultaneously harmless. Cursors live in `slack_cursors`,
 * so a restart resumes where it stopped and never replays history.
 *
 * Everything here is best-effort. Missing tokens, unconfigured channels, Slack
 * down, @slack/bolt absent: all degrade to a no-op listener. Nothing in this
 * file may throw into the supervisor.
 *
 * CLI (no Slack needed for the first two):
 *   tsx slack/listener.ts --parse "run qa on 8608"   grammar check, prints JSON
 *   tsx slack/listener.ts --queue                    show the pending queue
 *   tsx slack/listener.ts --once                     one polling pass
 *   tsx slack/listener.ts                            run standalone (socket or poll)
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../src/config.js';
import { db, logEvent } from '../src/lib/db.js';

// --------------------------------------------------------------- slack layer

interface SlackError extends Error { slackError?: string; retryAfter?: number }

type PostMod = {
  slackCall: (persona: string, method: string, payload: Record<string, unknown>,
              opts?: { retries?: number }) => Promise<any>;
  channelId: (key: string) => string;
  postChannel: (persona: string, channel: string, text: string,
                opts?: { thread_ts?: string }) => Promise<any>;
  botIdentities: () => Promise<Array<{ persona: string; user_id: string | null; bot_id: string | null }>>;
};

let postMod: PostMod | null | undefined;
/** Lazy so that merely importing this module costs nothing and never throws. */
async function slack(): Promise<PostMod | null> {
  if (postMod !== undefined) return postMod;
  try {
    // Named exports when the CJS module is interop-wrapped as ESM, `default`
    // when it is not — both shapes occur depending on how tsx resolves it.
    const mod = (await import(join(ROOT, 'slack', 'post.js'))) as
      Partial<PostMod> & { default?: PostMod };
    postMod = (typeof mod.slackCall === 'function' ? (mod as PostMod) : mod.default) ?? null;
  } catch {
    postMod = null;
  }
  return postMod;
}

// -------------------------------------------------------------------- schema
// Created here (not in src/lib/db.ts) so the listener is self-contained; the
// CREATE ... IF NOT EXISTS house pattern makes whichever module loads first
// authoritative and the rest no-ops.
db.exec(`
CREATE TABLE IF NOT EXISTS trigger_queue (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  source     TEXT NOT NULL,          -- slack_command | slack_handoff | local_handoff
  dedupe_key TEXT NOT NULL UNIQUE,   -- 'slack:<channel>:<ts>' — the replay guard
  action     TEXT NOT NULL,          -- run | status | pause | resume | deployed
  loop       TEXT,                   -- canonical loop name, '*' for the fleet, or NULL
  ticket     INTEGER,
  ref        TEXT,                   -- branch a 'deployed' command names (stage|master)
  actor      TEXT,                   -- Slack user id (human) or originating loop name
  channel    TEXT,                   -- where it came from, so the ack lands in the right place
  ts         TEXT,                   -- message ts, used as the ack's thread_ts
  claimed_at TEXT,                   -- set when the supervisor takes the row
  done_at    TEXT,
  result     TEXT
);
CREATE INDEX IF NOT EXISTS idx_trigger_pending ON trigger_queue(claimed_at, id);
CREATE INDEX IF NOT EXISTS idx_trigger_actor   ON trigger_queue(actor, created_at);

CREATE TABLE IF NOT EXISTS slack_cursors (
  channel    TEXT PRIMARY KEY,       -- Slack channel id
  last_ts    TEXT NOT NULL,          -- newest message ts already processed
  updated_at TEXT NOT NULL
);
`);

// `ref` was added when the 'deployed' command arrived. CREATE ... IF NOT EXISTS
// does nothing to a table that already exists, so an installation older than
// that column needs this one-line migration — otherwise every enqueue throws
// "no column named ref" and Slack intake goes silently dead.
try {
  const cols = db.prepare('PRAGMA table_info(trigger_queue)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'ref')) db.exec('ALTER TABLE trigger_queue ADD COLUMN ref TEXT');
} catch { /* fresh DB, or a concurrent writer already did it */ }

// -------------------------------------------------------------------- config

export interface TriggerConfig {
  enabled: boolean;
  poll_interval_ms: number;
  reconcile_interval_ms: number;
  channel_backoff_ms: number;
  history_limit: number;
  channels: string[];
  max_text_len: number;
  max_commands_per_actor_per_hour: number;
  require_mention: boolean;
  verbs: Record<string, string>;
  loops: Record<string, string>;
  /** token -> branch name, for the `deployed` command. Closed set, like loops. */
  refs: Record<string, string>;
  filler: string[];
  actions_enabled: string[];
  handoff: { enabled: boolean; routes: Record<string, string[]> };
}

const DEFAULTS: TriggerConfig = {
  enabled: true,
  poll_interval_ms: 30_000,
  reconcile_interval_ms: 300_000,
  channel_backoff_ms: 120_000,
  history_limit: 15,
  channels: ['feed', 'alerts', 'management'],
  max_text_len: 200,
  max_commands_per_actor_per_hour: 30,
  require_mention: false,
  verbs: {
    run: 'run', status: 'status', pause: 'pause', resume: 'resume', help: 'help',
    deployed: 'deployed',
  },
  loops: {},
  refs: { stage: 'stage', master: 'master' },
  filler: ['on', 'the', 'for', 'please', 'to'],
  actions_enabled: ['run', 'status', 'pause', 'resume', 'help', 'deployed'],
  handoff: { enabled: true, routes: {} },
};

/** Re-read each cycle so grammar edits apply without a restart. */
export function triggerConfig(): TriggerConfig {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'config', 'slack-triggers.json'), 'utf8')) as Partial<TriggerConfig>;
    return {
      ...DEFAULTS,
      ...raw,
      handoff: { ...DEFAULTS.handoff, ...(raw.handoff ?? {}) },
    };
  } catch {
    return DEFAULTS;                          // file missing/corrupt -> conservative defaults
  }
}

/** humans.json values + env, minus the FILL_IN placeholders. Empty = fail closed. */
export function allowlist(): string[] {
  let fromFile: string[] = [];
  try {
    const humans = JSON.parse(readFileSync(join(ROOT, 'config', 'humans.json'), 'utf8')) as Record<string, string>;
    fromFile = Object.entries(humans)
      .filter(([k, v]) => !k.startsWith('_') && typeof v === 'string' && isUserId(v))
      .map(([, v]) => v);
  } catch { /* no humans.json -> no allowlist -> no commands */ }
  const fromEnv = `${process.env.APPROVER_USER_IDS ?? ''},${process.env.ONELOOP_COMMAND_USER_IDS ?? ''}`
    .split(',').map((s) => s.trim()).filter(isUserId);
  return [...new Set([...fromFile, ...fromEnv])];
}

/** A real Slack account id, not a placeholder. Also the guard before any id is interpolated. */
export function isUserId(v: string): boolean {
  return /^[UW][A-Z0-9]{4,}$/.test(v) && !/FILL/i.test(v);
}

// ------------------------------------------------------------------ grammar

export type TriggerAction = 'run' | 'status' | 'pause' | 'resume' | 'help' | 'deployed';

/** Every action the parser may produce. Extending the type alone is not enough. */
const ACTIONS: TriggerAction[] = ['run', 'status', 'pause', 'resume', 'help', 'deployed'];

export interface ParsedCommand {
  action: TriggerAction;
  loop: string | null;       // canonical loop name, '*', or null
  ticket: number | null;
  /** Branch named by a 'deployed' command. Never free text — a key of cfg.refs. */
  ref: string | null;
  mentioned: boolean;
}

export type ParseResult =
  | { kind: 'command'; cmd: ParsedCommand }
  | { kind: 'unknown'; mentioned: boolean }   // addressed to us but not in the grammar
  | { kind: 'ignore' };                       // ordinary chat — say nothing, do nothing

const MENTION_RE = /^\s*<@([UW][A-Z0-9]+)>[:,]?\s*/;

/**
 * The ONLY path from Slack text to an action. Pure: no I/O, no side effects,
 * no state — which is what makes `--parse` a complete test of the control
 * surface. Rejects anything it does not fully understand.
 */
export function parseCommand(raw: string, cfg: TriggerConfig, botUserId?: string | null): ParseResult {
  if (typeof raw !== 'string') return { kind: 'ignore' };
  const text = raw.trim();
  if (!text || text.length > cfg.max_text_len) return { kind: 'ignore' };

  // 1. Is it addressed to us? A leading <@Uxxx> that is our monitor bot (or any
  //    leading mention while we have not resolved our own id yet).
  let body = text;
  let mentioned = false;
  const m = MENTION_RE.exec(body);
  if (m) {
    mentioned = botUserId ? m[1] === botUserId : true;
    body = body.slice(m[0].length);
  }
  if (cfg.require_mention && !mentioned) return { kind: 'ignore' };

  // 2. Normalise. Strip every Slack entity (<@U…>, <#C…>, <http…>, <!channel>)
  //    outright — a command never needs one, and this removes the whole class
  //    of "smuggle something inside an entity" tricks before tokenising.
  const tokens = body
    .replace(/<[^>]*>/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9#]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (!tokens.length) return mentioned ? { kind: 'unknown', mentioned } : { kind: 'ignore' };

  // 3. First token must be a verb, else this is ordinary chat.
  const action = cfg.verbs[tokens[0]] as TriggerAction | undefined;
  if (!action || !ACTIONS.includes(action)) {
    return mentioned ? { kind: 'unknown', mentioned } : { kind: 'ignore' };
  }
  if (!cfg.actions_enabled.includes(action)) return { kind: 'unknown', mentioned };

  // 4. Every remaining token must be consumed by loop | ticket | ref | filler.
  let loop: string | null = null;
  let ticket: number | null = null;
  let ref: string | null = null;
  for (const tok of tokens.slice(1)) {
    if (cfg.filler.includes(tok)) continue;
    // Branch names win for `deployed`, loop names for everything else: 'dev'
    // is both a loop alias and a branch, and reading it as the loop would make
    // `deployed dev` an unrecognised command rather than the obvious thing.
    const branch = action === 'deployed' ? cfg.refs?.[tok] : undefined;
    if (branch && ref === null) { ref = branch; continue; }
    const canonical = action === 'deployed' ? undefined : cfg.loops[tok];
    if (canonical && loop === null) { loop = canonical; continue; }
    const num = /^#?(\d{1,7})$/.exec(tok);
    if (num && ticket === null) {
      const n = Number(num[1]);
      if (n > 0) { ticket = n; continue; }
    }
    return { kind: 'unknown', mentioned };      // an unrecognised token voids the whole message
  }

  // 5. Per-action shape.
  if (action === 'run' && !loop) return { kind: 'unknown', mentioned };
  if ((action === 'pause' || action === 'resume' || action === 'help') && (loop || ticket || ref)) {
    return { kind: 'unknown', mentioned };
  }
  if (action === 'status' && ticket) return { kind: 'unknown', mentioned };
  if (action === 'run' && loop === '*' && ticket) return { kind: 'unknown', mentioned };
  // `deployed` reports a fact about a BRANCH: a loop name in it means the
  // sentence was something else ("deployed dev loop"?) and is not acted on.
  if (action === 'deployed' && loop) return { kind: 'unknown', mentioned };
  if (action !== 'deployed' && ref) return { kind: 'unknown', mentioned };

  return { kind: 'command', cmd: { action, loop, ticket, ref, mentioned } };
}

export function helpText(cfg = triggerConfig()): string {
  const loops = [...new Set(Object.values(cfg.loops))].filter((l) => l !== '*').join(' | ');
  return [
    '*One Loop commands* (allowlisted operators only, in the One Loop channels):',
    '• `run <loop>` — wake a loop now (`run devloop`)',
    '• `run <loop> on <ticket>` — put one ticket through a loop (`run qa on 8608`)',
    '• `status` — heartbeats, in-flight work, pause/quota state',
    '• `deployed` — you put the shadow stage branch up; this is what releases QA ' +
      '(`deployed master`, `deployed 12` for one ticket)',
    '• `pause` / `resume` — the human kill switch (state/PAUSE)',
    `loops: ${loops}`,
    'Anything else in these channels is treated as conversation, not instructions.',
  ].join('\n');
}

// -------------------------------------------------------------------- queue

export interface QueuedTrigger {
  id: number;
  source: string;
  action: TriggerAction;
  loop: string | null;
  ticket: number | null;
  ref: string | null;
  actor: string | null;
  channel: string | null;
  ts: string | null;
  created_at: string;
}

export interface EnqueueInput {
  source: 'slack_command' | 'slack_handoff' | 'local_handoff';
  dedupeKey: string;
  action: TriggerAction;
  loop?: string | null;
  ticket?: number | null;
  ref?: string | null;
  actor?: string | null;
  channel?: string | null;
  ts?: string | null;
}

/**
 * Add one trigger. Returns false when the dedupe key was already seen — the
 * single guarantee that a message processed by both Socket Mode and the
 * reconcile poll (or seen again after a restart) runs exactly once.
 * Note what is NOT stored: the message text. Nothing downstream can forward it.
 */
export function enqueueTrigger(t: EnqueueInput): boolean {
  try {
    const r = db.prepare(
      `INSERT OR IGNORE INTO trigger_queue (source, dedupe_key, action, loop, ticket, ref, actor, channel, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(t.source, t.dedupeKey, t.action, t.loop ?? null, t.ticket ?? null, t.ref ?? null,
          t.actor ?? null, t.channel ?? null, t.ts ?? null);
    return r.changes > 0;
  } catch {
    return false;                             // a locked/corrupt DB must not break intake
  }
}

/**
 * Take up to `limit` pending triggers and mark them claimed. Called by the
 * supervisor; safe if it throws nothing.
 *
 * Rows claimed but never completed (supervisor killed mid-apply) are closed out
 * as 'abandoned' rather than requeued — re-running a side-effectful trigger
 * after an unclean shutdown is worse than dropping it, and the loops' normal
 * GitLab scans pick the work up anyway.
 */
export function drainTriggers(limit = 20): QueuedTrigger[] {
  try {
    db.prepare(
      `UPDATE trigger_queue SET done_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), result = 'abandoned'
       WHERE claimed_at IS NOT NULL AND done_at IS NULL
         AND claimed_at < strftime('%Y-%m-%dT%H:%M:%fZ','now','-10 minutes')`,
    ).run();
    const rows = db.prepare(
      `SELECT id, source, action, loop, ticket, ref, actor, channel, ts, created_at
       FROM trigger_queue WHERE claimed_at IS NULL ORDER BY id LIMIT ?`,
    ).all(limit) as QueuedTrigger[];
    if (rows.length) {
      const claim = db.prepare(
        `UPDATE trigger_queue SET claimed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`);
      for (const r of rows) claim.run(r.id);
    }
    return rows;
  } catch {
    return [];
  }
}

export function completeTrigger(id: number, result: string): void {
  try {
    db.prepare(
      `UPDATE trigger_queue SET done_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), result = ? WHERE id = ?`,
    ).run(String(result).slice(0, 200), id);
  } catch { /* advisory */ }
}

export function pendingTriggerCount(): number {
  try {
    return (db.prepare('SELECT COUNT(*) n FROM trigger_queue WHERE claimed_at IS NULL')
      .get() as { n: number }).n;
  } catch {
    return 0;
  }
}

/**
 * Reply to the human who issued a command, in the thread of their message.
 * Only for human commands: acking a bot handoff would double the feed's volume
 * for no reader. Never throws.
 */
export async function ackTrigger(t: QueuedTrigger, text: string): Promise<void> {
  if (t.source !== 'slack_command' || !t.channel) return;
  try {
    const p = await slack();
    await p?.postChannel('monitor', t.channel, text, { thread_ts: t.ts ?? undefined });
  } catch (e) {
    logEvent({ loop: 'supervisor', event: 'trigger_ack_failed', detail: String(e).slice(0, 200) });
  }
}

// ------------------------------------------------------------ message intake

function actorCommandsThisHour(actor: string): number {
  try {
    return (db.prepare(
      `SELECT COUNT(*) n FROM trigger_queue WHERE actor = ?
         AND created_at > strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')`,
    ).get(actor) as { n: number }).n;
  } catch {
    return 0;
  }
}

/** Our own persona bots, so a handoff marker can be attributed. Cached; null until Slack answers. */
let identities: { users: Set<string>; bots: Set<string> } | null = null;
async function ownIdentities(): Promise<{ users: Set<string>; bots: Set<string> } | null> {
  if (identities) return identities;
  const p = await slack();
  if (!p) return null;
  try {
    const list = await p.botIdentities();
    if (!list.length) return null;
    identities = {
      users: new Set(list.map((i) => i.user_id).filter((v): v is string => !!v)),
      bots: new Set(list.map((i) => i.bot_id).filter((v): v is string => !!v)),
    };
    return identities;
  } catch {
    return null;
  }
}

/**
 * Our monitor bot's user id, used only to tell "@one-loop-monitor run devloop"
 * from a mention of somebody else. Only a real answer is cached — post.js
 * memoises auth.test itself, so retrying after a Slack outage costs nothing,
 * and until we know, a leading mention is treated as addressed to us (which
 * only ever makes the bot MORE willing to answer with help, never to act).
 */
let monitorUserId: string | null = null;
async function botUser(): Promise<string | null> {
  if (monitorUserId) return monitorUserId;
  try {
    const list = (await (await slack())?.botIdentities()) ?? [];
    monitorUserId = list.find((i) => i.persona === 'monitor')?.user_id ?? null;
  } catch { /* stays null */ }
  return monitorUserId;
}

/** The marker src/lib/feed.ts writes. Fixed here in code — never built from config input. */
const HANDOFF_RE = /\[\[oneloop:handoff v1 from=([a-z]+) to=([a-z]+) iid=(\d{1,7})\]\]/;

export interface RawMessage {
  ts?: string;
  text?: string;
  user?: string;
  bot_id?: string;
  subtype?: string;
  thread_ts?: string;
}

let noAllowlistWarned = false;

/**
 * One message -> at most one queue row. Shared by Socket Mode and the poller.
 * Returns a short reason string for logging/tests.
 */
export async function handleMessage(channel: string, msg: RawMessage): Promise<string> {
  const cfg = triggerConfig();
  if (!cfg.enabled) return 'disabled';
  if (!msg || typeof msg.ts !== 'string') return 'malformed';
  const text = typeof msg.text === 'string' ? msg.text : '';

  // --- (ii) agent handoffs: our own bots only -------------------------------
  const fromBot = !!msg.bot_id || msg.subtype === 'bot_message';
  if (fromBot) {
    if (!cfg.handoff.enabled) return 'handoff_disabled';
    const hm = HANDOFF_RE.exec(text);
    if (!hm) return 'bot_no_marker';
    const mine = await ownIdentities();
    // Fail closed: if we cannot prove the author is one of ours, do nothing.
    if (!mine) return 'identity_unknown';
    const authored = (msg.user && mine.users.has(msg.user)) || (msg.bot_id && mine.bots.has(msg.bot_id));
    if (!authored) return 'foreign_bot';
    const [, from, to, iid] = hm;
    if (!(cfg.handoff.routes[from] ?? []).includes(to)) return 'route_denied';
    const added = enqueueTrigger({
      source: 'slack_handoff', dedupeKey: `slack:${channel}:${msg.ts}`,
      action: 'run', loop: to, ticket: Number(iid), actor: from, channel, ts: msg.ts,
    });
    if (added) {
      logEvent({ loop: to, ticket: Number(iid), event: 'slack_handoff',
        detail: JSON.stringify({ from, to, iid: Number(iid), channel }) });
    }
    return added ? 'handoff_queued' : 'handoff_duplicate';
  }

  // --- (i) human commands ---------------------------------------------------
  if (msg.subtype) return 'subtype';                     // joins, edits, file shares…
  const user = typeof msg.user === 'string' ? msg.user : '';
  if (!user) return 'no_user';

  const parsed = parseCommand(text, cfg, await botUser());
  if (parsed.kind === 'ignore') return 'ignore';

  const allowed = allowlist();
  if (!allowed.length && !noAllowlistWarned) {
    noAllowlistWarned = true;
    logEvent({ loop: 'supervisor', event: 'trigger_no_allowlist',
      detail: 'config/humans.json holds only placeholders — Slack commands are refused' });
  }
  if (!allowed.includes(user)) {
    // Command-SHAPED text from someone not on the list is the interesting
    // security event; ordinary chat is not logged at all.
    logEvent({ loop: 'supervisor', event: 'slack_command_denied',
      detail: JSON.stringify({ actor: user, channel, ts: msg.ts,
        action: parsed.kind === 'command' ? parsed.cmd.action : 'unrecognised' }) });
    return 'not_allowlisted';
  }

  if (parsed.kind === 'unknown') {
    if (parsed.mentioned) {                              // addressed to us: answer, do nothing else
      try {
        const p = await slack();
        await p?.postChannel('monitor', channel, helpText(cfg), { thread_ts: msg.ts });
      } catch { /* best effort */ }
    }
    return 'unknown_command';
  }

  const { action, loop, ticket, ref } = parsed.cmd;
  if (action === 'help') {
    try {
      const p = await slack();
      await p?.postChannel('monitor', channel, helpText(cfg), { thread_ts: msg.ts });
    } catch { /* best effort */ }
    logEvent({ loop: 'supervisor', event: 'slack_command',
      detail: JSON.stringify({ actor: user, action: 'help', channel }) });
    return 'help';
  }

  if (actorCommandsThisHour(user) >= cfg.max_commands_per_actor_per_hour) {
    logEvent({ loop: 'supervisor', event: 'slack_command_throttled',
      detail: JSON.stringify({ actor: user, action, loop, ticket }) });
    return 'throttled';
  }

  const added = enqueueTrigger({
    source: 'slack_command', dedupeKey: `slack:${channel}:${msg.ts}`,
    action, loop, ticket, ref, actor: user, channel, ts: msg.ts,
  });
  if (added) {
    // The audit line: the ACTOR and the NORMALISED command, never the raw text.
    logEvent({ loop: loop && loop !== '*' ? loop : 'supervisor', ticket,
      event: 'slack_command',
      detail: JSON.stringify({ actor: user, action, loop, ticket, ref, channel, ts: msg.ts }) });
  }
  return added ? 'queued' : 'duplicate';
}

// ------------------------------------------------------------------- polling

const nowTs = (): string => (Date.now() / 1000).toFixed(6);
const backoffUntil = new Map<string, number>();

function getCursor(channel: string): string | null {
  try {
    const row = db.prepare('SELECT last_ts FROM slack_cursors WHERE channel = ?').get(channel) as
      | { last_ts: string } | undefined;
    return row?.last_ts ?? null;
  } catch {
    return null;
  }
}

function setCursor(channel: string, ts: string): void {
  try {
    db.prepare(
      `INSERT INTO slack_cursors (channel, last_ts, updated_at)
       VALUES (?, ?, strftime('%Y-%m-%dT%H:%M:%fZ','now'))
       ON CONFLICT(channel) DO UPDATE SET last_ts = excluded.last_ts, updated_at = excluded.updated_at`,
    ).run(channel, ts);
  } catch { /* advisory */ }
}

/**
 * One conversations.history pass over the configured channels.
 *
 * First sight of a channel records the cursor at "now" and processes NOTHING:
 * a fresh install (or a restored DB) must not replay a week of chat as
 * commands. From then on the cursor only moves forward, so no message is ever
 * handled twice even across restarts.
 */
export async function pollOnce(): Promise<number> {
  const cfg = triggerConfig();
  if (!cfg.enabled) return 0;
  const p = await slack();
  if (!p) return 0;
  let handled = 0;

  for (const key of cfg.channels) {
    let ch: string;
    try {
      ch = p.channelId(key);
    } catch {
      continue;                                          // channel not configured yet
    }
    if ((backoffUntil.get(ch) ?? 0) > Date.now()) continue;

    const cursor = getCursor(ch);
    if (!cursor) { setCursor(ch, nowTs()); continue; }   // baseline only — no history replay

    let res: { messages?: RawMessage[] };
    try {
      // retries: 0 — a blocking Retry-After sleep inside the supervisor's
      // interval is worse than skipping this channel for one cycle.
      res = await p.slackCall('monitor', 'conversations.history',
        { channel: ch, oldest: cursor, limit: cfg.history_limit, inclusive: false }, { retries: 0 });
    } catch (e) {
      const err = e as SlackError;
      const code = err.slackError ?? '';
      if (code === 'ratelimited') {
        backoffUntil.set(ch, Date.now() + Math.max(cfg.channel_backoff_ms, (err.retryAfter ?? 0) * 1000));
      } else {
        // not_in_channel / channel_not_found / network: back off and keep the
        // other channels alive. Logged once per backoff window, not per cycle.
        backoffUntil.set(ch, Date.now() + cfg.channel_backoff_ms);
        logEvent({ loop: 'supervisor', event: 'slack_poll_failed',
          detail: JSON.stringify({ channel: key, error: code || String(e).slice(0, 120) }) });
      }
      continue;
    }

    const msgs = (res.messages ?? []).slice().reverse();  // Slack returns newest-first
    for (const m of msgs) {
      try {
        await handleMessage(ch, m);
        handled++;
      } catch (e) {
        logEvent({ loop: 'supervisor', event: 'slack_intake_failed', detail: String(e).slice(0, 200) });
      }
    }
    if (msgs.length) setCursor(ch, msgs[msgs.length - 1].ts as string);
  }
  return handled;
}

// --------------------------------------------------------------- socket mode

/**
 * Socket Mode needs SLACK_APP_TOKEN_MONITOR (xapp-, scope connections:write).
 *
 * The prefix alone is NOT enough to decide: .env.example ships the placeholder
 * `SLACK_APP_TOKEN_MONITOR=xapp-REPLACE_ME`, which starts with `xapp-` and is
 * what is actually in .env today. Taking that as configured would send Bolt
 * into a doomed reconnect loop instead of quietly polling. A real app token is
 * long and contains no REPLACE/FILL marker.
 */
function realToken(v: string | undefined, prefix: string): boolean {
  return !!v && v.startsWith(prefix) && v.length > 30 && !/REPLACE|FILL/i.test(v);
}

function socketConfigured(): boolean {
  return realToken(process.env.SLACK_APP_TOKEN_MONITOR, 'xapp-')
    && realToken(process.env.SLACK_BOT_TOKEN_MONITOR ?? process.env.SLACK_TOKEN_MONITOR, 'xoxb-');
}

/** Returns the live Bolt app, or null if Socket Mode is unavailable for any reason. */
async function startSocket(): Promise<{ stop: () => Promise<void> } | null> {
  if (!socketConfigured()) return null;
  try {
    // Dynamic: @slack/bolt must not be a load-time dependency of the supervisor.
    const bolt = (await import('@slack/bolt')) as any;
    const App = bolt.App ?? bolt.default?.App;
    if (!App) return null;
    const app = new App({
      token: process.env.SLACK_BOT_TOKEN_MONITOR ?? process.env.SLACK_TOKEN_MONITOR,
      appToken: process.env.SLACK_APP_TOKEN_MONITOR,
      socketMode: true,
    });
    // Only 'message'. app_mention is deliberately NOT handled here: slack/approver.ts
    // already answers mentions with the pending-gate list, and a mention also
    // arrives as a message event — subscribing to both would double-reply.
    app.event('message', async ({ event }: { event: RawMessage & { channel?: string } }) => {
      if (!event?.channel) return;
      try {
        await handleMessage(event.channel, event);
      } catch (e) {
        logEvent({ loop: 'supervisor', event: 'slack_intake_failed', detail: String(e).slice(0, 200) });
      }
    });
    await app.start();
    return { stop: () => app.stop() };
  } catch (e) {
    logEvent({ loop: 'supervisor', event: 'slack_socket_failed', detail: String(e).slice(0, 200) });
    return null;
  }
}

// ------------------------------------------------------------------ lifecycle

export interface ListenerHandle {
  mode: 'socket' | 'poll' | 'off';
  stop: () => void;
}

/**
 * Start intake. NEVER throws and never rejects — the supervisor calls this at
 * boot and must survive every Slack failure mode (no tokens, no channels, no
 * network, no bolt).
 *
 * Socket Mode still runs a slow reconcile poll: cheap, and it closes the gap
 * if the socket drops or an event is missed. Dedupe makes the overlap free.
 */
export async function startListener(): Promise<ListenerHandle> {
  const cfg = triggerConfig();
  if (!cfg.enabled || process.env.ONELOOP_SLACK_LISTENER === '0') {
    return { mode: 'off', stop: () => {} };
  }
  if (!(await slack())) return { mode: 'off', stop: () => {} };

  const socket = await startSocket();
  const mode: ListenerHandle['mode'] = socket ? 'socket' : 'poll';
  const every = socket ? cfg.reconcile_interval_ms : cfg.poll_interval_ms;
  const timer = setInterval(() => {
    pollOnce().catch((e) => logEvent({
      loop: 'supervisor', event: 'slack_poll_failed', detail: String(e).slice(0, 200) }));
  }, every);
  timer.unref?.();
  pollOnce().catch(() => {});                            // seed cursors immediately

  logEvent({ loop: 'supervisor', event: 'slack_listener_start',
    detail: JSON.stringify({ mode, channels: cfg.channels, every_ms: every,
      allowlisted: allowlist().length }) });
  return {
    mode,
    stop: () => { clearInterval(timer); void socket?.stop(); },
  };
}

// ------------------------------------------------------------------ CLI

const isMain = !!process.argv[1] && /listener\.(ts|js|mts|cts|mjs|cjs)$/.test(process.argv[1]);
if (isMain) {
  (async () => {
    const argv = process.argv.slice(2);
    const pi = argv.indexOf('--parse');
    if (pi !== -1) {                                     // grammar check, no Slack, no writes
      console.log(JSON.stringify(parseCommand(argv.slice(pi + 1).join(' '), triggerConfig(), null), null, 2));
      return;
    }
    if (argv.includes('--queue')) {
      console.log(JSON.stringify(db.prepare(
        'SELECT * FROM trigger_queue ORDER BY id DESC LIMIT 25').all(), null, 2));
      return;
    }
    if (argv.includes('--once')) {
      console.log(`handled ${await pollOnce()} message(s)`);
      return;
    }
    const h = await startListener();
    console.log(`one-loop listener up (${h.mode}); ${allowlist().length} allowlisted operator(s), ` +
      `${pendingTriggerCount()} trigger(s) pending`);
    if (h.mode === 'off') console.log('  (disabled: config/slack-triggers.json enabled=false, ONELOOP_SLACK_LISTENER=0, or no slack layer)');
    if (h.mode === 'poll') console.log('  (SLACK_APP_TOKEN_MONITOR unset -> conversations.history polling; set it for Socket Mode)');
    setInterval(() => {}, 1 << 30);                      // keep the process alive
  })().catch((err) => { console.error(err); process.exit(1); });
}
