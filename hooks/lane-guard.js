#!/usr/bin/env node
'use strict';
/**
 * PreToolUse guard: a fleet may only mutate ITS OWN tickets.
 *
 * Two fleets — the polling-loop one and the agentic end-to-end one — run the
 * same roles, with the same tools, against the same GitLab project. Nothing
 * they already enforce can tell them apart: label-guard sees a legal
 * transition, git-guard sees a correctly named branch aimed at a configured
 * base. Both are right, and both fleets would be "correct" while racing each
 * other on one ticket, producing two branches, two MRs, and two sets of review
 * threads on work a human handed to exactly one of them.
 *
 * So each ticket carries a LANE TAG (config/lane.json), and this guard denies
 * any mutation on a ticket that is not this fleet's. The scan prompts filter on
 * the same tag, but a prompt is an optimisation and this is the guarantee.
 *
 * Fails CLOSED on an unverifiable ticket, for the same reason label-guard does:
 * the entire point of reading the tag from GitLab is that it is read, not
 * remembered. The one deliberate exception is a ticket that carries NO lane tag
 * at all — see UNTAGGED below.
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

/** Tools that change something a second fleet could collide with. */
const MUTATIONS = [
  'mcp__gitlab__update_issue',
  'mcp__gitlab__create_issue_note',
  'mcp__gitlab__create_merge_request',
  'mcp__gitlab__update_merge_request',
  'mcp__gitlab__merge_merge_request',
  'mcp__gitlab__create_merge_request_note',
  'mcp__gitlab__create_merge_request_thread',
  'mcp__gitlab__create_merge_request_discussion_note',
  'mcp__gitlab__push_files',
  'mcp__gitlab__create_branch',
];

/**
 * A ticket with no lane tag at all is ALLOWED, deliberately.
 *
 * The alternative wedges the system on its first run: the PM loop files a
 * ticket, and the tag is applied by a human deciding which fleet gets the work.
 * Denying untagged tickets would deny the PM its own output. The collision this
 * guard exists to prevent needs the OTHER fleet's tag to be present — an
 * untagged ticket is not being worked by anyone else, so there is nothing to
 * race. Set ONELOOP_LANE_STRICT=1 to require the tag positively.
 */
const STRICT = String(process.env.ONELOOP_LANE_STRICT || '') === '1';

function ticketIidFrom(tool, ti) {
  const direct = ti.issue_iid || ti.iid;
  if (direct) return String(direct);
  // MR-shaped calls: the ticket is the one in the branch name, which is what
  // actually says whose work this is — the session env says whose RUN it is.
  const branch = String(ti.source_branch || ti.branch || '');
  const m = /\/ticket-(\d{1,7})(?:-|$)/.exec(branch);
  if (m) return m[1];
  return String(process.env.ONELOOP_TICKET_IID || '').trim() || null;
}

async function main() {
  const data = C.readInput();
  const tool = data.tool_name || '';
  const ti = data.tool_input || {};
  C.pauseCheck(tool);

  if (!MUTATIONS.includes(tool)) C.allow();

  const l = C.lane();
  const iid = ticketIidFrom(tool, ti);
  if (!iid) {
    // Nothing to check against. create_merge_request on a promotion branch has
    // no ticket, and those are git-guard's business, not this guard's.
    C.allow();
  }

  const verified = await C.issueLabelsResult(iid);
  if (!verified.labels) {
    const why = verified.message ? ` (${verified.message})` : '';
    if (['network', 'timeout', 'server'].includes(verified.kind)) {
      C.deny('Cannot confirm this ticket belongs to your fleet: ' +
        C.unreachableText(verified.kind + why) +
        ' Two fleets share this project, so an unverified ticket is not safe to touch.',
        { tool, network: true, kind: verified.kind });
    }
    C.deny(`Cannot read ticket #${iid}'s labels${why}, so the guard cannot confirm it is ` +
      `this fleet's ('${l.tag}'). Two fleets share this project and the tag is read from ` +
      'GitLab rather than remembered. Stop and report this.', { tool, kind: verified.kind });
  }

  const labels = verified.labels;
  const foreign = (l.foreignTags || []).filter((t) => labels.has(t));
  if (foreign.length) {
    C.deny(`Ticket #${iid} belongs to another fleet — it carries ${JSON.stringify(foreign)}. ` +
      `You are the '${l.name}' fleet and handle '${l.tag}' tickets only. That other fleet may ` +
      'be mid-run on this exact ticket right now; a second branch and MR on it is the ' +
      'collision this guard exists to prevent. Leave it alone and say so in your report.',
      { tool, ticket: iid });
  }

  if (STRICT && !labels.has(l.tag)) {
    C.deny(`Ticket #${iid} does not carry '${l.tag}' and ONELOOP_LANE_STRICT is on, so ` +
      'work is restricted to explicitly assigned tickets. Ask for the tag to be applied.',
      { tool, ticket: iid });
  }

  C.allow();
}

main().catch((err) => {
  // Fail-open on internal errors, but LOG the failure. Never crash the session.
  C.logFailure('lane-guard', err);
  process.exit(0);
});
