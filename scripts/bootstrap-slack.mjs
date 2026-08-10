#!/usr/bin/env node
// One-shot Slack setup: create the #oneloop-* channels, write their ids back into
// .env + config/slack-channels.json, then invite every persona bot into all of them.
// Human invites are a SEPARATE opt-in step (--invite-humans) because inviting real
// colleagues notifies them — see config/humans.json.
//
//   node scripts/bootstrap-slack.mjs --dry-run      # show what would happen
//   node scripts/bootstrap-slack.mjs                # create channels + add bots
//   node scripts/bootstrap-slack.mjs --invite-humans
//
// Requires one-loop-monitor to hold channels:manage + channels:write.invites.
// Idempotent: existing channels are reused (name_taken is not an error).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ENV_PATH = join(ROOT, '.env');
const CHANNELS_PATH = join(ROOT, 'config/slack-channels.json');
const HUMANS_PATH = join(ROOT, 'config/humans.json');

const DRY = process.argv.includes('--dry-run');
const INVITE_HUMANS = process.argv.includes('--invite-humans');

const readEnv = () => {
  const env = {};
  for (const line of readFileSync(ENV_PATH, 'utf8').split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#') || !t.includes('=')) continue;
    const i = t.indexOf('=');
    env[t.slice(0, i).trim()] = t.slice(i + 1).trim();
  }
  return env;
};

const env = readEnv();
const ADMIN = env.SLACK_BOT_TOKEN_MONITOR;
if (!ADMIN || ADMIN.includes('REPLACE_ME')) {
  console.error('SLACK_BOT_TOKEN_MONITOR missing from .env'); process.exit(1);
}

const call = async (method, token, params = {}, post = true) => {
  const opts = post
    ? { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(params) }
    : { headers: { Authorization: `Bearer ${token}` } };
  const url = post ? `https://slack.com/api/${method}`
                   : `https://slack.com/api/${method}?${new URLSearchParams(params)}`;
  const res = await fetch(url, opts);
  return res.json();
};

// Every channel One Loop needs. All five are its own — nothing posts into the
// team's existing channels, so the fleet can be run (and muted) in isolation.
const WANTED = [
  { key: 'feed', name: 'oneloop-feed', envKey: 'ONELOOP_FEED_CHANNEL',
    purpose: 'One Loop: per-ticket status from every loop' },
  { key: 'design', name: 'oneloop-design', envKey: 'ONELOOP_DESIGN_CHANNEL',
    purpose: 'One Loop: design drafts and human design review' },
  { key: 'approvals', name: 'oneloop-approvals', envKey: 'ONELOOP_APPROVALS_CHANNEL',
    purpose: 'One Loop: human approval gates (buttons)' },
  { key: 'alerts', name: 'oneloop-alerts', envKey: 'ONELOOP_ALERTS_CHANNEL',
    purpose: 'One Loop: blockers, budget trips, stuck work' },
  { key: 'management', name: 'oneloop-management', envKey: 'ONELOOP_MANAGEMENT_CHANNEL',
    purpose: 'One Loop: orchestrator sprint digests + release go-ahead' },
];

const PERSONAS = ['PM', 'DESIGNER', 'DEV', 'REVIEW', 'QA', 'AUTOMATION', 'MONITOR'];

// Which humans belong in which channel. Everyone lands in alerts + feed is opt-in.
const HUMAN_CHANNELS = {
  design: ['design_review', 'owner'],
  approvals: ['owner', 'merge', 'deploy', 'design_review', 'qa_cases', 'ws_go_ahead'],
  alerts: ['owner'],
  feed: ['owner'],
};

const resolved = {};

console.log(DRY ? 'DRY RUN — nothing will be changed\n' : 'Creating channels\n');

for (const ch of WANTED) {
  if (DRY) { console.log(`  would create #${ch.name}`); continue; }
  let id = null;
  const created = await call('conversations.create', ADMIN, { name: ch.name, is_private: false });
  if (created.ok) {
    id = created.channel.id;
    console.log(`  created  #${ch.name}  ${id}`);
    await call('conversations.setPurpose', ADMIN, { channel: id, purpose: ch.purpose });
  } else if (created.error === 'name_taken') {
    // Already exists — find its id.
    let cursor = '';
    do {
      const list = await call('conversations.list', ADMIN,
        { limit: 1000, exclude_archived: true, types: 'public_channel', cursor }, false);
      if (!list.ok) { console.log(`  ERROR listing: ${list.error}`); break; }
      const hit = list.channels.find((c) => c.name === ch.name);
      if (hit) { id = hit.id; break; }
      cursor = list.response_metadata?.next_cursor || '';
    } while (cursor);
    console.log(id ? `  exists   #${ch.name}  ${id}` : `  ERROR    #${ch.name} taken but not visible`);
  } else {
    console.log(`  ERROR    #${ch.name}: ${created.error}`);
  }
  if (id) resolved[ch.key] = { id, envKey: ch.envKey };
}

// Persist ids to .env and config/slack-channels.json
if (!DRY && Object.keys(resolved).length) {
  let envText = readFileSync(ENV_PATH, 'utf8');
  for (const { id, envKey } of Object.values(resolved)) {
    envText = new RegExp(`^${envKey}=.*$`, 'm').test(envText)
      ? envText.replace(new RegExp(`^${envKey}=.*$`, 'm'), `${envKey}=${id}`)
      : `${envText.trimEnd()}\n${envKey}=${id}\n`;
  }
  writeFileSync(ENV_PATH, envText);

  if (existsSync(CHANNELS_PATH)) {
    const cfg = JSON.parse(readFileSync(CHANNELS_PATH, 'utf8'));
    for (const [key, { id }] of Object.entries(resolved)) cfg[key] = id;
    writeFileSync(CHANNELS_PATH, JSON.stringify(cfg, null, 2) + '\n');
  }
  console.log('\n  ids written to .env and config/slack-channels.json');
}

// Invite the bots
console.log('\nAdding persona bots');
const allChannels = Object.entries(resolved).map(([k, v]) => [k, v.id]);

// Public channels: each bot self-joins (conversations.join, needs channels:join).
// PRIVATE channels: self-join is impossible by design — the monitor invites the
// others with groups:write, and if that is not granted yet we print the one
// /invite line a human can paste into the channel instead.
for (const [key, id] of allChannels) {
  const info = await call('conversations.info', ADMIN, { channel: id }, false);
  const isPrivate = info.ok ? Boolean(info.channel.is_private) : false;
  if (!info.ok) console.log(`  (could not read #${key}: ${info.error})`);

  if (isPrivate) {
    const botHandles = PERSONAS
      .filter((p) => env[`SLACK_BOT_TOKEN_${p}`] && !env[`SLACK_BOT_TOKEN_${p}`].includes('REPLACE_ME'))
      .map((p) => `@oneloop${p.toLowerCase()}`);
    if (DRY) { console.log(`  #${key} is PRIVATE — would invite ${botHandles.length} bots`); continue; }

    // Resolve each persona's own user id, then invite them all in one call.
    const ids = [];
    for (const p of PERSONAS) {
      const t = env[`SLACK_BOT_TOKEN_${p}`];
      if (!t || t.includes('REPLACE_ME')) continue;
      const who = await call('auth.test', t, {});
      if (who.ok) ids.push(who.user_id);
    }
    const r = await call('conversations.invite', ADMIN, { channel: id, users: ids.join(',') });
    if (r.ok) {
      console.log(`  invited ${ids.length} bots -> #${key} (private)`);
    } else if (r.error === 'already_in_channel') {
      console.log(`  all bots already in #${key}`);
    } else {
      console.log(`  #${key} (private): ${r.error}`);
      console.log(`    paste this in the channel instead:  /invite ${botHandles.join(' ')}`);
    }
    continue;
  }

  for (const persona of PERSONAS) {
    const token = env[`SLACK_BOT_TOKEN_${persona}`];
    if (!token || token.includes('REPLACE_ME')) continue;
    if (DRY) { console.log(`  would join ${persona.toLowerCase()} -> #${key}`); continue; }
    const r = await call('conversations.join', token, { channel: id });
    const state = r.ok ? 'joined ' : (r.error === 'already_in_channel' ? 'present' : `FAIL ${r.error}`);
    console.log(`  ${state} ${persona.toLowerCase().padEnd(11)} #${key}`);
  }
}

// Invite the humans — opt-in only
if (INVITE_HUMANS) {
  console.log('\nInviting humans');
  const humans = JSON.parse(readFileSync(HUMANS_PATH, 'utf8'));
  for (const [key, roles] of Object.entries(HUMAN_CHANNELS)) {
    const id = resolved[key]?.id;
    if (!id) continue;
    const users = [...new Set(roles.map((r) => humans[r]).filter((u) => u && !u.includes('FILL_IN')))];
    if (!users.length) { console.log(`  #${key}: no real user ids yet — skipped`); continue; }
    if (DRY) { console.log(`  would invite ${users.join(',')} -> #${key}`); continue; }
    const r = await call('conversations.invite', ADMIN, { channel: id, users: users.join(',') });
    console.log(r.ok ? `  invited ${users.length} -> #${key}`
                     : `  #${key}: ${r.error}${r.errors ? ' ' + JSON.stringify(r.errors) : ''}`);
  }
} else {
  console.log('\nHumans not invited (re-run with --invite-humans once config/humans.json has real ids)');
}

console.log('\nNext: node scripts/check-slack.mjs');
