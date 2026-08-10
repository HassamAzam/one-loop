/**
 * src/lib/feed.ts — narrate the fleet's work into #oneloop-feed.
 *
 * Every loop announces when it PICKS UP a ticket, when it STARTS working, and
 * what it DID when it finishes, so the feed reads as a running account of the
 * sprint rather than going silent for hours.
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
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ROOT } from '../config.js';
import { logEvent } from './db.js';

type Poster = {
  postStatus?: (loop: string, ticket: string | number, text: string) => Promise<unknown>;
  postThread?: (persona: string, channelKey: string, ticket: string | number, text: string) => Promise<unknown>;
};

let cached: Poster | null | undefined;

async function poster(): Promise<Poster | null> {
  if (cached !== undefined) return cached;
  try {
    cached = (await import(join(ROOT, 'slack', 'post.js'))) as Poster;
  } catch {
    cached = null;   // slack layer absent — every call below becomes a no-op
  }
  return cached;
}

/** DRY_RUN must be visible in the feed, or a rehearsal reads as real work. */
function prefix(): string {
  return existsSync(join(ROOT, 'state', 'DRY_RUN')) ? '[dry run] ' : '';
}

/** Collapse an agent's final message to one readable line. */
function oneLine(s: string | undefined, max = 280): string {
  if (!s) return '(no summary)';
  const flat = s.replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat || '(no summary)';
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
  const p = await poster();
  if (!p?.postStatus) return;
  await safe('done', loop, iid, async () => {
    await p.postStatus!(loop, iid, `${prefix()}${loop} ${ok ? 'done' : 'FAILED'}`);
    if (p.postThread) {
      await p.postThread(loop, 'feed', iid, `${prefix()}${ok ? 'done' : 'failed'}: ${oneLine(summary)}`);
    }
  });
}
