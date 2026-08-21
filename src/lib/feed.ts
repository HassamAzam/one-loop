/**
 * src/lib/feed.ts — narrate the fleet's work into #oneloop-feed.
 *
 * Every loop announces when it PICKS UP a ticket, when it STARTS working, and
 * what it DID when it finishes, so the feed reads as a running account of the
 * sprint rather than going silent for hours. On top of that:
 *   feedBlocked()     an agent needs a human — thread line + #oneloop-alerts
 *                     ping of the responsible person. Impossible to miss.
 *   feedHandoff()     "devloop -> codereview: MR ready" — the line that makes
 *                     the pipeline legible, and (via a fixed marker) the thing
 *                     that wakes the next loop through slack/listener.ts.
 *   feedLoopSummary() one line every ~7.5h per loop, so a quiet loop still
 *                     proves it is alive without turning the feed into noise.
 *   feedFromResult()  map a worker's own end-of-run markers onto the two above.
 *
 * Two message shapes, both from slack/post.js:
 *   postStatus(loop, iid, text)   ONE root message per ticket, created once and
 *                                 edited forever. Always authored by the monitor
 *                                 token, because a ticket crosses several
 *                                 personas and chat.update only works on your
 *                                 own message. This is the ticket's CURRENT state.
 *   postThread(persona, 'feed', iid, text)
 *                                 A line in that ticket's thread, in the loop's
 *                                 OWN voice — this is what the seven personas
 *                                 are for. History lives in the thread; the root
 *                                 stays a one-line summary.
 *
 * Deliberately silent on empty scans: five loops polling every five minutes
 * would post ~1,400 "found nothing" messages a day and train everyone to mute
 * the channel — the exact failure the alerting design tries to avoid.
 *
 * Every function is best-effort: Slack being down, a missing token, or an
 * unbuilt slack layer must never fail a loop iteration or lose work.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.js';
import { db, logEvent } from './db.js';
import { slackEnabled } from './lane.js';

type Poster = {
  postStatus?: (loop: string, ticket: string | number, text: string) => Promise<unknown>;
  postThread?: (persona: string, channelKey: string, ticket: string | number, text: string) => Promise<unknown>;
  postChannel?: (persona: string, channelKeyOrId: string, text: string,
                 opts?: { thread_ts?: string }) => Promise<unknown>;
  postAlert?: (text: string, mentions?: string[]) => Promise<unknown>;
};

let cached: Poster | null | undefined;

async function poster(): Promise<Poster | null> {
  if (cached !== undefined) return cached;
  // A fleet configured silent never loads the Slack layer at all. Checked here,
  // once, rather than at each of the eight call sites: every narration path in
  // this file funnels through poster(), so this is the single point where
  // "this fleet does not speak" can be made true rather than remembered.
  if (!slackEnabled()) {
    cached = null;
    return cached;
  }
  try {
    // slack/post.js is CommonJS. Importing it from a CJS-transpiled module hands
    // back the named exports; from a true ESM module it hands back { default }.
    // Both shapes are accepted — reading only the first one is how this layer
    // would silently no-op (never throwing, never logging) if the repo's module
    // format ever changed. run-iteration.ts guards the same way.
    const mod = (await import(join(ROOT, 'slack', 'post.js'))) as Poster & { default?: Poster };
    cached = (typeof mod.postStatus === 'function' ? mod : mod.default) ?? null;
  } catch {
    cached = null;   // slack layer absent — every call below becomes a no-op
  }
  return cached;
}

/** DRY_RUN must be visible in the feed, or a rehearsal reads as real work. */
function prefix(): string {
  return existsSync(join(ROOT, 'state', 'DRY_RUN')) ? '[dry run] ' : '';
}

/**
 * Collapse an agent's final message to one readable line.
 *
 * Angle brackets are stripped: everything in here is MODEL-GENERATED text
 * flowing into a channel humans watch, and Slack's mention syntax lives
 * entirely inside them (`<!channel>`, `<!here>`, `<@U…>`). Removing `<` and `>`
 * turns an injected group ping into inert text — plain "@channel" typed by an
 * app notifies nobody — without mangling ordinary prose.
 */
function oneLine(s: string | undefined, max = 280): string {
  if (!s) return '(no summary)';
  const flat = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || '(no summary)';
}

/** config/humans.json, minus the FILL_IN placeholders. */
function humans(): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(join(ROOT, 'config', 'humans.json'), 'utf8')) as Record<string, string>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!k.startsWith('_') && typeof v === 'string' && /^[UW][A-Z0-9]{4,}$/.test(v) && !/FILL/i.test(v)) {
        out[k] = v;
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * Who owns a blockage from this loop? The gate each loop feeds is the person
 * who can actually unblock it; `owner` (Hassam) is the catch-all, and is also
 * added whenever the specific human is still a placeholder — a blocker must
 * never be addressed to nobody.
 */
const BLOCK_OWNER: Record<string, string> = {
  pm: 'owner',
  designer: 'design_review',
  devloop: 'owner',
  codereview: 'merge',
  qa: 'qa_cases',
  automation: 'deploy',
  orchestrator: 'ws_go_ahead',
};

function responsible(loop: string): string[] {
  const h = humans();
  const ids = [h[BLOCK_OWNER[loop] ?? 'owner'], h.owner].filter((v): v is string => !!v);
  return [...new Set(ids)];
}

async function safe(what: string, loop: string, iid: number | undefined, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
  } catch (e) {
    // Never throw into the loop; record it so a silent feed is diagnosable.
    logEvent({ loop, ticket: iid, event: 'feed_post_failed', detail: `${what}: ${String(e)}` });
  }
}

/** A scan found work. One line per ticket, so the root exists before any thread reply. */
export async function feedPickup(loop: string, items: { iid: number; title?: string; kind?: string }[]): Promise<void> {
  bump(loop, 'scanned');
  bump(loop, 'picked', items.length);
  await maybeSummary(loop);                     // hourly liveness line, rate-limited
  if (!items.length) return;                    // silence on empty scans, by design
  const p = await poster();
  if (!p?.postStatus) return;
  for (const item of items) {
    await safe('pickup', loop, item.iid, async () => {
      const title = item.title ? ` ${item.title}` : '';
      await p.postStatus!(loop, item.iid, `${prefix()}picked up${title}`);
      if (p.postThread) {
        await p.postThread(loop, 'feed', item.iid,
          `${prefix()}picked this up${item.kind ? ` (${item.kind})` : ''}`);
      }
    });
  }
}

/** A worker is about to start. Says what it is about to do, in the loop's voice. */
export async function feedStart(
  loop: string,
  iid: number,
  detail: { title?: string; branch?: string; baseBranch?: string; sizeLabel?: string; port?: number },
): Promise<void> {
  const p = await poster();
  if (!p?.postStatus) return;
  await safe('start', loop, iid, async () => {
    await p.postStatus!(loop, iid, `${prefix()}${loop} working${detail.title ? ` — ${detail.title}` : ''}`);
    if (!p.postThread) return;
    const bits: string[] = [`${prefix()}starting work`];
    if (detail.sizeLabel) bits.push(`${detail.sizeLabel} → \`${detail.baseBranch}\``);
    if (detail.branch) bits.push(`branch \`${detail.branch}\``);
    if (detail.port) bits.push(`port ${detail.port}`);
    await p.postThread(loop, 'feed', iid, bits.join(' · '));
  });
}

/** A worker finished. Reports what it actually did. */
export async function feedDone(loop: string, iid: number, summary: string | undefined, ok = true): Promise<void> {
  bump(loop, ok ? 'done' : 'failed');
  const p = await poster();
  if (!p?.postStatus) return;
  await safe('done', loop, iid, async () => {
    await p.postStatus!(loop, iid, `${prefix()}${loop} ${ok ? 'done' : 'FAILED'}`);
    if (p.postThread) {
      await p.postThread(loop, 'feed', iid, `${prefix()}${ok ? 'done' : 'failed'}: ${oneLine(summary)}`);
    }
  });
}

// ------------------------------------------------------------------ blocked

/**
 * An agent cannot proceed without a human. This is the loudest thing the feed
 * layer does, and deliberately so: the ticket's status root flips to BLOCKED
 * (so the board reads correctly at a glance), the thread records the reason in
 * the loop's own voice, and #oneloop-alerts pings the human who can actually
 * clear it. Three places, one event — a blocker cannot be missed by anyone
 * watching any of them.
 *
 * `reason` is agent-written text: it is flattened and de-fanged by oneLine()
 * before it reaches a channel.
 */
export async function feedBlocked(
  loop: string, iid: number, reason: string, mentions?: string[],
): Promise<void> {
  bump(loop, 'blocked');
  const who = (mentions?.length ? mentions : responsible(loop)).filter(Boolean);
  const why = oneLine(reason, 200);

  // A blocker is STICKY: the condition that caused it (a permission wall, a
  // missing credential, a human gate) persists until a person clears it, and
  // the loop re-runs every few minutes. Paging on every re-discovery turns the
  // pager into noise and teaches everyone to mute it — which costs you the one
  // alert that mattered. So: page once per (loop, ticket), then stay quiet for
  // BLOCK_REPEAT_MS. A DIFFERENT ticket or loop still pages immediately.
  const repeat = isRepeatBlocker(loop, iid);
  logEvent({
    loop, ticket: iid, event: repeat ? 'feed_blocked_repeat' : 'feed_blocked', detail: why,
  });

  const p = await poster();
  if (!p) return;
  await safe('blocked', loop, iid, async () => {
    // The root is an EDIT of one existing message, so it never notifies —
    // always keep it current so the board reads correctly at a glance.
    if (p.postStatus) await p.postStatus(loop, iid, `${prefix()}:rotating_light: BLOCKED — ${why}`);
    if (repeat) return;                    // still blocked, already paged — say nothing more
    if (p.postThread) {
      await p.postThread(loop, 'feed', iid, `${prefix()}:rotating_light: *blocked, needs a human* — ${why}`);
    }
    // The alert channel is the pager. It carries the ticket, the loop and the
    // reason inline, so nobody has to open the feed to know what broke.
    if (p.postAlert) await p.postAlert(`${prefix()}:rotating_light: [#${iid}] ${loop} is BLOCKED — ${why}`, who);
  });
}

/** Minimum gap between blocker pages for the SAME loop+ticket. */
const BLOCK_REPEAT_MS = Number(process.env.ONELOOP_BLOCK_REPEAT_MS) > 0
  ? Number(process.env.ONELOOP_BLOCK_REPEAT_MS) : 30 * 60_000;

const lastBlock = new Map<string, number>();

/**
 * Has this exact (loop, ticket) already paged inside the window?
 *
 * Backed by the events table as well as memory, so a supervisor restart does
 * not re-page every open blocker — restarts are frequent while the system is
 * being brought up, and that is precisely when the spam is worst.
 */
function isRepeatBlocker(loop: string, iid: number): boolean {
  const key = `${loop}:${iid}`;
  const now = Date.now();
  const cached = lastBlock.get(key);
  if (cached !== undefined && now - cached < BLOCK_REPEAT_MS) return true;
  if (cached === undefined) {
    try {
      const row = db.prepare(
        `SELECT ts FROM events WHERE loop = ? AND ticket = ? AND event = 'feed_blocked'
         ORDER BY id DESC LIMIT 1`,
      ).get(loop, iid) as { ts: string } | undefined;
      const prev = row ? Date.parse(row.ts) || 0 : 0;
      if (prev && now - prev < BLOCK_REPEAT_MS) { lastBlock.set(key, prev); return true; }
    } catch { /* advisory — never block paging on a DB hiccup */ }
  }
  lastBlock.set(key, now);   // claim the window before the caller awaits Slack
  return false;
}

// ------------------------------------------------------------------- deploy

/**
 * The promotion merged; a human now has to deploy the shadow branch.
 *
 * This is the fleet's one standing ASK of a person, so it is written to be
 * actionable on a phone: what landed, which branch, and the exact word to
 * reply. QA is held until that reply arrives (src/lib/deploys.ts), so the
 * message also says what is waiting on it — a request with no stated
 * consequence gets read and put down.
 *
 * Posted once per (ticket, ref): a re-run of the merge item finds the work
 * already done and must not re-page.
 */
export async function feedDeployNeeded(iid: number, result: string): Promise<void> {
  const m = /DEPLOY_REQUESTED:\s*([A-Za-z0-9._\-/]{1,60})[^\S\r\n]*(.*)/.exec(result);
  const ref = m?.[1] ?? 'stage';
  const what = oneLine(m?.[2] ?? '', 160);

  try {
    const row = db.prepare(
      `SELECT ts FROM events WHERE ticket = ? AND event = 'deploy_ping'
       ORDER BY id DESC LIMIT 1`,
    ).get(iid) as { ts: string } | undefined;
    if (row && Date.now() - (Date.parse(row.ts) || 0) < 60 * 60_000) return;
  } catch { /* advisory */ }
  logEvent({ loop: 'devloop', ticket: iid, event: 'deploy_ping', detail: JSON.stringify({ ref }) });

  const ask = `deploy \`${ref}\`, then reply \`deployed\` here (or press *stage deployed* on the dashboard). ` +
    'QA starts the moment you do.';
  const p = await poster();
  if (!p) return;
  await safe('deploy_needed', 'devloop', iid, async () => {
    if (p.postStatus) await p.postStatus('devloop', iid, `${prefix()}:rocket: merged & promoted to \`${ref}\` — awaiting deploy`);
    if (p.postThread) {
      await p.postThread('devloop', 'feed', iid,
        `${prefix()}:rocket: merged into the base and promoted to \`${ref}\`${what ? ` — ${what}` : ''}.\n${ask}`);
    }
    if (p.postAlert) {
      await p.postAlert(`${prefix()}:rocket: [#${iid}] needs a deploy — ${ask}`, responsible('devloop'));
    }
  });
}

// ------------------------------------------------------------------ handoff

/** Loop names the handoff marker may name. Anything else is not a loop. */
const LOOP_NAMES = ['pm', 'designer', 'devloop', 'codereview', 'qa', 'automation', 'orchestrator'];

/**
 * Build the machine-readable half of a handoff line.
 *
 * This exact string is what slack/listener.ts matches to wake the next loop —
 * a FIXED marker written by the poster, never a phrase parsed out of prose.
 * Keeping it in the message (rather than in a side channel) means the thing
 * the humans read and the thing the machine acts on can never diverge.
 */
export function handoffMarker(fromLoop: string, toLoop: string, iid: number): string {
  return `[[oneloop:handoff v1 from=${fromLoop} to=${toLoop} iid=${iid}]]`;
}

/**
 * One loop passes a ticket to the next: "devloop -> codereview: MR ready for
 * review". Posted in the ticket thread in the sending loop's voice, with the
 * status root updated so the board shows who holds the ticket now.
 *
 * The Slack message IS the wakeup: the listener sees the marker and queues a
 * run of `toLoop`. If Slack cannot be reached the trigger is queued locally
 * instead, so a network blip delays the pipeline rather than breaking it.
 * Either way this is an ACCELERATOR — the receiving loop's next GitLab scan
 * would find the same work; the handoff just means it happens in seconds.
 */
export async function feedHandoff(
  fromLoop: string, toLoop: string, iid: number, why: string,
): Promise<void> {
  if (!LOOP_NAMES.includes(toLoop) || !LOOP_NAMES.includes(fromLoop)) {
    logEvent({ loop: fromLoop, ticket: iid, event: 'feed_handoff_invalid', detail: `${fromLoop}->${toLoop}` });
    return;
  }
  const line = oneLine(why, 180);
  logEvent({ loop: fromLoop, ticket: iid, event: 'feed_handoff',
    detail: JSON.stringify({ to: toLoop, why: line }) });

  const p = await poster();
  let posted = false;
  if (p?.postThread) {
    await safe('handoff', fromLoop, iid, async () => {
      if (p.postStatus) await p.postStatus(fromLoop, iid, `${prefix()}${fromLoop} → ${toLoop}: ${line}`);
      await p.postThread!(fromLoop, 'feed', iid,
        `${prefix()}→ handing off to *${toLoop}*: ${line}  ${handoffMarker(fromLoop, toLoop, iid)}`);
      posted = true;
    });
  }
  if (posted) return;

  // Slack unreachable — enqueue the wakeup directly so the handoff still lands.
  try {
    const { enqueueTrigger } = await import('../../slack/listener.js');
    enqueueTrigger({
      source: 'local_handoff',
      // Same shape as the Slack path's key, bucketed to 5 minutes so a retry
      // storm cannot enqueue the same handoff repeatedly.
      dedupeKey: `local:${fromLoop}:${toLoop}:${iid}:${Math.floor(Date.now() / 300_000)}`,
      action: 'run', loop: toLoop, ticket: iid, actor: fromLoop,
    });
  } catch { /* listener absent — the receiving loop's scan will find it anyway */ }
}

// ------------------------------------------------------------ loop summaries

interface Tally { scanned: number; picked: number; done: number; failed: number; blocked: number }
const zero = (): Tally => ({ scanned: 0, picked: 0, done: 0, failed: 0, blocked: 0 });
const tallies = new Map<string, Tally>();
const lastSummary = new Map<string, number>();

// Idle heartbeat cadence: at most one "nothing to pick up" line per loop per
// 7.5h (was 1h until 2026-08-11). Hourly was still chatty enough to train
// people to mute the channel — 7 loops × 24h × idle = ~168 heartbeat lines/day.
// At 7.5h each loop posts ~3 heartbeats/day, so a quiet fleet still proves it
// is alive (absence is informative) without swamping the actual events.
// Override with ONELOOP_SUMMARY_MIN_MS for one-off testing.
const SUMMARY_MIN_MS = Number(process.env.ONELOOP_SUMMARY_MIN_MS) > 0
  ? Number(process.env.ONELOOP_SUMMARY_MIN_MS)
  : 7.5 * 3_600_000;

function bump(loop: string, k: keyof Tally, n = 1): void {
  const t = tallies.get(loop) ?? zero();
  t[k] += n;
  tallies.set(loop, t);
}

/**
 * When did this loop last post a summary? Read from `events` once per process,
 * so a supervisor restart neither resets the hourly clock (a burst of summaries
 * on every restart) nor silences it.
 *
 * A loop that has never posted one is baselined at "now" — the first summary is
 * due an hour from now, not immediately — and that baseline is WRITTEN DOWN.
 * Keeping it only in memory looks equivalent but is not: a supervisor that
 * restarts more often than once an hour would re-baseline every time and never
 * post a summary at all, which is precisely the case where proof of life
 * matters most.
 */
function lastSummaryAt(loop: string): number {
  const cached = lastSummary.get(loop);
  if (cached !== undefined) return cached;
  let t = 0;
  try {
    const row = db.prepare(
      `SELECT ts FROM events WHERE loop = ? AND event IN ('feed_summary','feed_summary_baseline')
       ORDER BY id DESC LIMIT 1`,
    ).get(loop) as { ts: string } | undefined;
    if (row) t = Date.parse(row.ts) || 0;
  } catch { /* advisory */ }
  if (!t) {
    t = Date.now();
    logEvent({ loop, event: 'feed_summary_baseline', detail: 'hourly summary clock started' });
  }
  lastSummary.set(loop, t);
  return t;
}

/**
 * Proof of life for a loop, whether or not it did anything.
 *
 * The rate limit is the whole design: six loops narrating every 5-minute scan
 * would post ~1,700 lines a day and everyone would mute the channel — which is
 * exactly how a real blocker gets missed. One line every 7.5h per loop is small
 * enough to stay readable and regular enough that its ABSENCE is informative.
 *
 * Returns true if it actually posted.
 */
export async function feedLoopSummary(
  loop: string,
  counts: { scanned?: number; picked?: number; done?: number; failed?: number; blocked?: number },
): Promise<boolean> {
  if (Date.now() - lastSummaryAt(loop) < SUMMARY_MIN_MS) return false;
  const c = { scanned: 0, picked: 0, done: 0, failed: 0, blocked: 0, ...counts };

  const bits: string[] = [`${c.scanned} scan${c.scanned === 1 ? '' : 's'}`];
  if (c.picked) bits.push(`${c.picked} picked up`);
  if (c.done) bits.push(`${c.done} done`);
  if (c.failed) bits.push(`${c.failed} failed`);
  if (c.blocked) bits.push(`${c.blocked} blocked`);
  if (bits.length === 1) bits.push('nothing to pick up');

  // Claim the hour BEFORE the await: two concurrent callers must not both post.
  lastSummary.set(loop, Date.now());
  const p = await poster();
  if (!p?.postChannel) return false;
  let ok = false;
  await safe('summary', loop, undefined, async () => {
    await p.postChannel!(loop, 'feed', `${prefix()}_${loop} · last hour: ${bits.join(', ')}_`);
    ok = true;
  });
  if (ok) logEvent({ loop, event: 'feed_summary', detail: JSON.stringify(c) });
  return ok;
}

/** Flush the accumulated tally if the hour is up. Called from feedPickup, so
 *  every loop that is scanning at all gets one automatically. */
async function maybeSummary(loop: string): Promise<void> {
  if (Date.now() - lastSummaryAt(loop) < SUMMARY_MIN_MS) return;
  const t = tallies.get(loop) ?? zero();
  tallies.set(loop, zero());
  await feedLoopSummary(loop, t);
}

// -------------------------------------------------- worker-result dispatch

/**
 * Map a worker's OWN end-of-run markers onto the announcements above.
 *
 * This is not prose parsing of untrusted input: these markers are part of the
 * prompt contract this fleet already uses for human gates
 * (DESIGN_REVIEW_REQUESTED, MERGE_GATE_REQUESTED, MAINTENANCE_BLOCK), and the
 * only thing taken from the line is a target loop name checked against a fixed
 * list plus free text that is flattened before it is posted. Nothing here can
 * start a session — feedHandoff queues a trigger, and the supervisor decides.
 *
 *   BLOCKED: <reason>            -> feedBlocked
 *   HANDOFF: <loop> <why>        -> feedHandoff
 *   MAINTENANCE_BLOCK[: reason]  -> feedBlocked (existing qa marker)
 */
export async function feedFromResult(loop: string, iid: number, result: string): Promise<string[]> {
  const found: string[] = [];
  if (!result) return found;

  const blocked = /^\s*BLOCKED:\s*(.+)$/mi.exec(result);
  if (blocked) {
    found.push('blocked');
    await feedBlocked(loop, iid, blocked[1]);
  } else if (/MAINTENANCE_BLOCK/.test(result)) {
    const m = /MAINTENANCE_BLOCK:?\s*(.*)$/m.exec(result);
    found.push('blocked');
    await feedBlocked(loop, iid, m?.[1]?.trim() || 'maintenance window / environment unavailable');
  }

  const handoff = /^\s*HANDOFF:\s*([a-z]+)\b[ \t]*(.*)$/mi.exec(result);
  if (handoff) {
    const to = handoff[1].toLowerCase();
    if (LOOP_NAMES.includes(to)) {
      found.push(`handoff:${to}`);
      await feedHandoff(loop, to, iid, handoff[2] || 'work ready for the next stage');
    }
  }
  return found;
}
