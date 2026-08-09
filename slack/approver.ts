// slack/approver.ts — One Loop human-gate app (Bolt for JS, Socket Mode).
// Run with: tsx slack/approver.ts        (launchd: com.oneloop.approver)
//
// One always-on process handles ALL human gates. Gate messages are posted
// with the MONITOR token (Slack routes button clicks to the app that posted
// the message — one live process, seven identities). Decisions land in the
// SQLite gates table; waiting loop runners poll SQLite, never the Slack API.
//
// Also exported for supervisor-side use (no Bolt process required):
//   postGate(gate, ticket, summary)  post buttons + open the gates row
//   pollReactionGates()              reaction-emoji fallback: one pass over
//                                    undecided gates via reactions.get
// CLI one-shots:
//   tsx slack/approver.ts --poll
//   tsx slack/approver.ts --post-gate <gate> <ticket> <summary...>
//
// Tokens (names only, values live in the mode-600 .env):
//   SLACK_BOT_TOKEN_MONITOR (xoxb-), SLACK_APP_TOKEN_MONITOR (xapp-)
// Allowlist: config/humans.json values + APPROVER_USER_IDS (comma-separated).

import fs from 'node:fs';
import path from 'node:path';
import { App } from '@slack/bolt';
// CommonJS siblings — default-import so this file runs under tsx whether the
// package is resolved as CJS or ESM.
import post from './post.js';
import slackDb from './db.js';

const { slackCall, channelId } = post as {
  slackCall: (persona: string, method: string, payload: Record<string, unknown>) => Promise<any>;
  channelId: (key: string) => string;
};
const { ROOT, db, openGate, decideGate, undecidedGates, gateByTs } = slackDb as any;

// ---- the closed gate enum (mirrors the workflow-label closed set) --------
export type Gate = 'design_review' | 'qa_cases' | 'merge' | 'deploy' | 'ws_go_ahead';
export const GATES: Gate[] = ['design_review', 'qa_cases', 'merge', 'deploy', 'ws_go_ahead'];

const APPROVE_EMOJI = 'white_check_mark';
const REJECT_EMOJI = 'x';

// ---- allowlist -----------------------------------------------------------
// config/humans.json is a flat map: { owner, merge, deploy, design_review,
// qa_cases, ws_go_ahead } -> Slack user id. Any listed human may decide any
// gate (they are all trusted operators); the per-gate entry is used for the
// @mention on the gate message.
function loadHumans(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'humans.json'), 'utf8'));
  } catch {
    return {};
  }
}

function allowlist(): string[] {
  const fromFile = Object.entries(loadHumans())
    .filter(([k, v]) => !k.startsWith('_') && typeof v === 'string' && /^[UW]/.test(v) && !/FILL/i.test(v))
    .map(([, v]) => v as string);
  const fromEnv = (process.env.APPROVER_USER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return [...new Set([...fromFile, ...fromEnv])];
}

// ---- posting a gate ------------------------------------------------------
export async function postGate(gate: Gate, ticket: string | number, summary: string): Promise<any> {
  if (!GATES.includes(gate)) throw new Error(`unknown gate "${gate}" (one of: ${GATES.join('|')})`);
  const humans = loadHumans();
  const mention = humans[gate] && !/FILL/i.test(humans[gate]) ? ` <@${humans[gate]}>` : '';
  const value = JSON.stringify({ gate, ticket: String(ticket) });
  const r = await slackCall('monitor', 'chat.postMessage', {
    channel: channelId('approvals'),
    text: `[#${ticket}] ${gate}: ${summary}${mention}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: `*[#${ticket}]* \`${gate}\`${mention}\n${summary}` } },
      { type: 'actions', elements: [
        { type: 'button', style: 'primary', action_id: 'gate_approve', value,
          text: { type: 'plain_text', text: 'Approve' } },
        { type: 'button', style: 'danger', action_id: 'gate_reject', value,
          text: { type: 'plain_text', text: 'Reject' } },
      ] },
      { type: 'context', elements: [{ type: 'mrkdwn',
        text: 'Fallback while the approver is down: react :white_check_mark: to approve, :x: to reject (allowlisted approvers only).' }] },
    ],
  });
  openGate(gate, ticket, r.ts);
  return r;
}

// Strip the buttons -> a gate can never be double-fired; the channel stays a
// permanent human-readable audit log mirroring the gates table row for row.
async function seal(channel: string, ts: string, gate: string, ticket: string | number,
                    decision: string, actor: string): Promise<void> {
  await slackCall('monitor', 'chat.update', {
    channel, ts,
    text: `[#${ticket}] ${gate}: ${decision} by <@${actor}>`,
    blocks: [{ type: 'section', text: { type: 'mrkdwn',
      text: `*[#${ticket}]* \`${gate}\` — *${decision}* by <@${actor}>` } }],
  });
}

// ---- reaction fallback ---------------------------------------------------
// Applies a single reaction to a gate message if it decides the gate.
async function applyReaction(channel: string, ts: string, user: string, reaction: string): Promise<boolean> {
  const g = gateByTs(ts);
  if (!g) return false;
  const decision = reaction === APPROVE_EMOJI ? 'approved' : reaction === REJECT_EMOJI ? 'rejected' : null;
  if (!decision || !allowlist().includes(user)) return false;
  decideGate(g.gate, g.ticket, decision, user, ts);
  await seal(channel, ts, g.gate, g.ticket, decision, user);
  return true;
}

// Zero-extra-runtime fallback: poll reactions on every undecided gate message
// with the monitor token. reactions.get targets a single known message by
// channel+ts — it never touches history endpoints. Writes the same gates
// decision row, so waiting loops are agnostic to which path was used.
export async function pollReactionGates(): Promise<Array<{ gate: string; ticket: number; decision: string; actor: string }>> {
  const decided: Array<{ gate: string; ticket: number; decision: string; actor: string }> = [];
  const allowed = allowlist();
  for (const g of undecidedGates()) {
    if (!g.slack_ts) continue;
    let r: any;
    try {
      r = await slackCall('monitor', 'reactions.get',
        { channel: channelId('approvals'), timestamp: g.slack_ts, full: true });
    } catch {
      continue;                                   // message deleted / channel misconfig — skip, keep polling others
    }
    for (const rx of r.message?.reactions ?? []) {
      const decision = rx.name === APPROVE_EMOJI ? 'approved' : rx.name === REJECT_EMOJI ? 'rejected' : null;
      if (!decision) continue;
      const actor = (rx.users || []).find((u: string) => allowed.includes(u));
      if (!actor) continue;
      decideGate(g.gate, g.ticket, decision, actor, g.slack_ts);
      await seal(channelId('approvals'), g.slack_ts, g.gate, g.ticket, decision, actor);
      decided.push({ gate: g.gate, ticket: g.ticket, decision, actor });
      break;
    }
  }
  return decided;
}

// ---- the Bolt app --------------------------------------------------------
export function buildApp(): App {
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN_MONITOR || process.env.SLACK_TOKEN_MONITOR,
    appToken: process.env.SLACK_APP_TOKEN_MONITOR,
    socketMode: true,
  });

  const decide = (decision: 'approved' | 'rejected') =>
    async ({ ack, body, action, client }: any) => {
      await ack();
      let parsed: { gate: string; ticket: string };
      try { parsed = JSON.parse(action.value); } catch { return; }
      const { gate, ticket } = parsed;
      const actor = body.user.id;
      if (!allowlist().includes(actor)) {
        await client.chat.postEphemeral({
          channel: body.channel.id, user: actor,
          text: `Only listed approvers (config/humans.json / APPROVER_USER_IDS) can decide \`${gate}\` gates.`,
        });
        return;
      }
      decideGate(gate, ticket, decision, actor, body.message.ts);
      await seal(body.channel.id, body.message.ts, gate, ticket, decision, actor);
    };
  app.action('gate_approve', decide('approved'));
  app.action('gate_reject', decide('rejected'));

  // Reaction fallback, live path: reaction_added events while the app is up.
  app.event('reaction_added', async ({ event }: any) => {
    if (event.item?.type !== 'message') return;
    try {
      await applyReaction(event.item.channel, event.item.ts, event.user, event.reaction);
    } catch (err) {
      console.error('reaction gate error:', err);
    }
  });

  // Monitor's event mirror rides the same socket: message.channels -> SQLite.
  // Every other loop reads the mirror, not the Slack API.
  const mirror = db.prepare(`INSERT OR IGNORE INTO slack_messages
    (channel, ts, thread_ts, user, text) VALUES (?,?,?,?,?)`);
  app.event('message', async ({ event }: any) => {
    if (event.subtype) return;
    mirror.run(event.channel, event.ts, event.thread_ts ?? null, event.user ?? '', event.text ?? '');
  });

  // Humans can @one-loop-monitor for a pending-gate status line.
  app.event('app_mention', async ({ event, say }: any) => {
    const pending = undecidedGates();
    const lines = pending.length
      ? pending.map((g: any) => `- \`${g.gate}\` on #${g.ticket} (since ${g.requested_at}Z)`).join('\n')
      : 'none';
    await say({ thread_ts: event.ts, text: `Pending human gates:\n${lines}` });
  });

  return app;
}

// ---- entrypoint ----------------------------------------------------------
const isMain = !!process.argv[1] && /approver\.(ts|js|mts|cts|mjs|cjs)$/.test(process.argv[1]);
if (isMain) {
  (async () => {
    if (process.argv.includes('--poll')) {                 // one fallback pass, then exit
      const decided = await pollReactionGates();
      console.log(JSON.stringify(decided));
      return;
    }
    const gi = process.argv.indexOf('--post-gate');        // supervisor-friendly CLI
    if (gi !== -1) {
      const [gate, ticket, ...rest] = process.argv.slice(gi + 1);
      const r = await postGate(gate as Gate, ticket, rest.join(' ') || '(no summary)');
      console.log(`gate ${gate} posted for #${ticket} ts=${r.ts}`);
      return;
    }
    const app = buildApp();
    await app.start();
    console.log('one-loop approver up (socket mode); reaction-fallback sweep every 60s');
    setInterval(() => { pollReactionGates().catch((e) => console.error('poll error:', e)); }, 60_000);
  })().catch((err) => { console.error(err); process.exit(1); });
}
