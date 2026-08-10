// slack/post.js — persona-token Slack Web API caller. Plain fetch, no SDK.
// All posting happens in the supervisor layer (runner post-iteration step,
// blockers, approver) — loop agents never call Slack and never hold tokens.
//
// Exports:
//   slackCall(persona, method, payload, opts)  raw Web API call under a persona token
//   postStatus(loop, ticket, text)        ONE edited status root per ticket in #oneloop-feed
//   postThread(persona, channelKey, ticket, text)  threaded event under the ticket root
//   postChannel(persona, channelKeyOrId, text, opts)  generic post (top-level or in a thread)
//   postAlert(text, mentions)             alert line in #oneloop-alerts (monitor persona)
//   channelId(key)                        resolve feed|design|approvals|alerts|management
//   resolveChannel(keyOrId)               channelId() for a known key, pass-through for a raw id
//   botIdentity(persona)                  cached auth.test -> { user_id, bot_id } (null if no token)
//   botIdentities()                       every persona we hold a token for, deduped
//
// Channel ids come from config/slack-channels.json; the plan-era env names
// (ONELOOP_FEED_CHANNEL, ...) override when set. Thread anchors persist in the
// slack_threads table so any process finds a ticket's thread without a
// history call.
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = process.env.ONE_LOOP_ROOT || process.env.ONELOOP_ROOT || path.join(__dirname, '..');
try { require('dotenv').config({ path: path.join(ROOT, '.env') }); } catch (_) { /* env may come from the shell */ }

const { getThread, putThread, delThread } = require('./db.js');

// loop/persona name -> token env vars (first set var wins). Loop-name aliases
// (devloop, codereview, orchestrator) let callers pass ONELOOP_ROLE through.
// Canonical names are SLACK_BOT_TOKEN_*; SLACK_TOKEN_* is accepted as an alias.
const TOKEN_VARS = {
  pm:           ['SLACK_BOT_TOKEN_PM', 'SLACK_TOKEN_PM'],
  designer:     ['SLACK_BOT_TOKEN_DESIGNER', 'SLACK_TOKEN_DESIGNER'],
  dev:          ['SLACK_BOT_TOKEN_DEV', 'SLACK_TOKEN_DEV'],
  devloop:      ['SLACK_BOT_TOKEN_DEV', 'SLACK_TOKEN_DEV'],
  review:       ['SLACK_BOT_TOKEN_REVIEW', 'SLACK_TOKEN_REVIEW'],
  codereview:   ['SLACK_BOT_TOKEN_REVIEW', 'SLACK_TOKEN_REVIEW'],
  qa:           ['SLACK_BOT_TOKEN_QA', 'SLACK_TOKEN_QA'],
  automation:   ['SLACK_BOT_TOKEN_AUTOMATION', 'SLACK_TOKEN_AUTOMATION'],
  monitor:      ['SLACK_BOT_TOKEN_MONITOR', 'SLACK_TOKEN_MONITOR'],
  orchestrator: ['SLACK_BOT_TOKEN_MONITOR', 'SLACK_TOKEN_MONITOR'],   // orchestrator speaks as monitor
};

function token(persona) {
  const vars = TOKEN_VARS[persona];
  if (!vars) throw new Error(`unknown persona "${persona}" (one of: ${Object.keys(TOKEN_VARS).join('|')})`);
  for (const v of vars) if (process.env[v]) return process.env[v];
  throw new Error(`no Slack token for persona "${persona}" — set ${vars[0]} in .env`);
}

// ---- channel resolution --------------------------------------------------
const CHANNEL_ENV = {
  feed: 'ONELOOP_FEED_CHANNEL',
  design: 'ONELOOP_DESIGN_CHANNEL',
  approvals: 'ONELOOP_APPROVALS_CHANNEL',
  alerts: 'ONELOOP_ALERTS_CHANNEL',
  management: 'ONELOOP_MANAGEMENT_CHANNEL',
};
let _channelFile = null;
function channelFile() {
  if (_channelFile === null) {
    try {
      _channelFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'slack-channels.json'), 'utf8'));
    } catch (_) { _channelFile = {}; }
  }
  return _channelFile;
}
function channelId(key) {
  if (!(key in CHANNEL_ENV)) throw new Error(`unknown channel key "${key}" (one of: ${Object.keys(CHANNEL_ENV).join('|')})`);
  const id = process.env[CHANNEL_ENV[key]] || channelFile()[key];
  if (!id || /REPLACE|FILL/i.test(String(id))) {
    throw new Error(`channel id for "${key}" not configured — fill config/slack-channels.json (or set ${CHANNEL_ENV[key]})`);
  }
  return id;
}

// Accept either a One Loop channel KEY ('feed') or an already-resolved Slack
// id ('C0…'/'G0…'/'D0…'). Callers that carry an id from an inbound event (the
// listener acking a command in the channel it arrived on) have no key to use.
function resolveChannel(keyOrId) {
  const v = String(keyOrId || '');
  if (v in CHANNEL_ENV) return channelId(v);
  if (/^[CGD][A-Z0-9]{5,}$/i.test(v)) return v;
  throw new Error(`"${v}" is neither a channel key (${Object.keys(CHANNEL_ENV).join('|')}) nor a Slack channel id`);
}

// ---- raw Web API call ----------------------------------------------------
// Form-encoded on purpose: read methods (reactions.get, conversations.*) do
// not accept JSON bodies, while write methods accept both — form encoding
// with JSON-stringified nested values (blocks etc.) works for every method.
function formEncode(payload) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(payload || {})) {
    if (v === undefined || v === null) continue;
    params.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  return params.toString();
}

// opts: { retries = 2 } — the 429 sleep is a real blocking wait, so pollers
// that must stay responsive (slack/listener.ts) pass retries: 0 and handle the
// 'ratelimited' error themselves with their own per-channel backoff. A legacy
// numeric 4th argument is still read as the internal attempt counter.
// Thrown errors carry .slackError (the raw Slack code) so callers can branch on
// 'ratelimited' / 'not_in_channel' without matching on message text.
async function slackCall(persona, method, payload, opts = {}) {
  const o = typeof opts === 'number' ? { _attempt: opts } : (opts || {});
  const retries = o.retries === undefined ? 2 : o.retries;
  const attempt = o._attempt || 0;
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded; charset=utf-8',
      authorization: `Bearer ${token(persona)}`,
    },
    body: formEncode(payload),
  });
  if (res.status === 429 && attempt < retries) {        // honor Retry-After
    const wait = (parseInt(res.headers.get('retry-after'), 10) || 5) * 1000;
    await new Promise((r) => setTimeout(r, wait));
    return slackCall(persona, method, payload, { retries, _attempt: attempt + 1 });
  }
  const data = await res.json();
  if (!data.ok) {
    const err = new Error(`slack ${method} (${persona}): ${data.error}`);
    err.slackError = data.error;
    err.retryAfter = parseInt(res.headers.get('retry-after'), 10) || undefined;
    throw err;
  }
  return data;
}

// ---- bot identity --------------------------------------------------------
// Who are we, per persona? Needed to tell OUR OWN messages apart from anybody
// else's bot traffic — the listener only honours a handoff marker when the
// message was authored by one of these identities. Cached for process life:
// a bot's user_id/bot_id never changes, and auth.test is rate-limited.
const CANONICAL_PERSONAS = ['pm', 'designer', 'dev', 'review', 'qa', 'automation', 'monitor'];
const _identities = new Map();
async function botIdentity(persona) {
  if (_identities.has(persona)) return _identities.get(persona);
  let ident = null;
  try {
    const r = await slackCall(persona, 'auth.test', {}, { retries: 0 });
    ident = { user_id: r.user_id || null, bot_id: r.bot_id || null };
  } catch (_) {
    ident = null;                       // no token, bad token, or Slack unreachable
  }
  _identities.set(persona, ident);
  return ident;
}
/** Identities for every persona we actually hold a token for. */
async function botIdentities() {
  const out = [];
  for (const p of CANONICAL_PERSONAS) {
    const ident = await botIdentity(p);
    if (ident && (ident.user_id || ident.bot_id)) out.push({ persona: p, ...ident });
  }
  return out;
}

// ---- per-ticket status root in #oneloop-feed -----------------------------
// ONE message per ticket: created once, edited forever (chat.update, never
// reposted). The root is always posted AND edited under the MONITOR token —
// chat.update only works on the posting app's own messages, and a ticket
// passes through several personas (pm -> designer -> dev -> review -> qa), so
// per-persona roots would break on the first cross-loop update. The calling
// loop is attributed in the line itself; personas speak under their own
// identity via postThread() in the ticket's thread.
async function postStatus(loop, ticket, text) {
  const ch = channelId('feed');
  const iid = String(ticket);
  const line = `[#${iid}] ${text}  ·  ${loop}`;
  const row = getThread.get(ch, iid);
  if (row) {
    try {
      return await slackCall('monitor', 'chat.update', { channel: ch, ts: row.thread_ts, text: line });
    } catch (err) {
      if (!/message_not_found|cant_update_message/.test(String(err && err.message))) throw err;
      delThread.run(ch, iid);                            // anchor lost (deleted / legacy owner) — repost
    }
  }
  const r = await slackCall('monitor', 'chat.postMessage', { channel: ch, text: line });
  putThread.run(ch, iid, r.ts);
  return r;
}

// Threaded event under the ticket's root, in the persona's own voice. Falls
// back to a top-level message if the channel has no registered anchor yet.
async function postThread(persona, channelKey, ticket, text) {
  const ch = channelId(channelKey);
  const row = getThread.get(ch, String(ticket));
  return slackCall(persona, 'chat.postMessage', {
    channel: ch,
    thread_ts: row ? row.thread_ts : undefined,
    text: `[#${ticket}] ${text}`,
  });
}

// Generic post. postStatus/postThread are both TICKET-shaped (they key off a
// GitLab iid); this is the escape hatch for messages that have no ticket — the
// hourly per-loop liveness summary, and the listener's threaded ack of a human
// command in whatever channel it arrived on.
//   opts: { thread_ts, blocks, unfurl_links = false }
// Links are not unfurled by default: these are status lines, and an unfurled
// GitLab preview under every one of them makes the channel unreadable.
async function postChannel(persona, channelKeyOrId, text, opts = {}) {
  return slackCall(persona, 'chat.postMessage', {
    channel: resolveChannel(channelKeyOrId),
    text,
    thread_ts: opts.thread_ts,
    blocks: opts.blocks,
    unfurl_links: opts.unfurl_links === undefined ? false : opts.unfurl_links,
  });
}

// ---- alerts --------------------------------------------------------------
// postAlert('devloop wedged on #8441', ['U_HASSAM']) -> #oneloop-alerts under
// the monitor persona, mentions first. Accepts raw user ids or <@U...> forms.
async function postAlert(text, mentions = []) {
  const pre = (mentions || [])
    .filter(Boolean)
    .map((u) => (String(u).startsWith('<') ? String(u) : `<@${u}>`))
    .join(' ');
  return slackCall('monitor', 'chat.postMessage', {
    channel: channelId('alerts'),
    text: pre ? `${pre} ${text}` : text,
  });
}

module.exports = {
  slackCall, channelId, resolveChannel,
  postStatus, postThread, postChannel, postAlert,
  botIdentity, botIdentities,
};
