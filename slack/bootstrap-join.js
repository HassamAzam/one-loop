#!/usr/bin/env node
// slack/bootstrap-join.js — self-join every persona bot into the public One
// Loop channels via conversations.join (needs the channels:join scope; works
// for PUBLIC channels only). chat:write alone does not put a bot in a
// channel, and hand-inviting seven bots into five channels is 35 clicks.
//
// Run once after: apps installed, tokens in .env, channels created, ids in
// config/slack-channels.json.   Usage: node slack/bootstrap-join.js
'use strict';
const { slackCall, channelId } = require('./post.js');

const PERSONAS = ['pm', 'designer', 'dev', 'review', 'qa', 'automation', 'monitor'];
const CHANNEL_KEYS = ['feed', 'design', 'approvals', 'alerts', 'ws_management'];

(async () => {
  let failures = 0;
  for (const key of CHANNEL_KEYS) {
    let ch;
    try {
      ch = channelId(key);
    } catch (err) {
      console.warn(`skip ${key}: ${err.message}`);
      continue;
    }
    for (const persona of PERSONAS) {
      try {
        await slackCall(persona, 'conversations.join', { channel: ch });
        console.log(`ok      ${persona} -> ${key} (${ch})`);
      } catch (err) {
        failures += 1;
        console.error(`FAILED  ${persona} -> ${key} (${ch}): ${err.message}`);
      }
    }
  }
  if (failures) {
    console.error(`\n${failures} join(s) failed — private channels need a manual /invite; missing tokens need .env entries.`);
    process.exit(1);
  }
  console.log('\nall personas joined all configured channels');
})();
