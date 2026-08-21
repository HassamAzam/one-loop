#!/usr/bin/env node
'use strict';
/**
 * PreToolUse guard: closed workflow-label state machine for arbisoft/erp.
 *
 * Intercepts: mcp__gitlab__create_issue, update_issue, create_label,
 * update_label, delete_label.
 *
 * Invariants:
 *   1. Closed set -- only workflow labels are machine-writable; every other
 *      label (module/size/type/sprint, Minor/Major, "No QA", "AI") persists.
 *   2. Swap semantics -- the live GitLab MCP update_issue schema has NO
 *      add_labels/remove_labels, only a full-replacement labels array, so the
 *      guard diffs the proposed array against the ticket's CURRENT labels
 *      (read-only API fetch via the GITLAB_READ_TOKEN PAT) and denies when it
 *      cannot verify. It fails CLOSED on every failure -- a guessed label diff
 *      would corrupt the board -- but the deny message names the actual cause,
 *      because "the VPN is down, stop" and "your token is wrong, escalate" and
 *      "that iid does not exist, fix it" are three different instructions and
 *      one generic "retry once" reply teaches the agent to spin.
 *   3. Role scoping -- each loop only performs its transitions; the human-only
 *      transitions appear in no role's list (structurally impossible).
 *
 * ALLOW_DESIGN_SWAP env flag (default false) gates the designer's
 * Design -> Selected For Development swap until the Design-tag ruling lands.
 */
const path = require('node:path');
const C = require(path.join(__dirname, '_common.js'));

C.bailIfNotOneloop();

// The seven-label machine-writable swap set (GitLab label ids 418-424).
const WORKFLOW = new Set([
  'Selected For Development', 'In Progress', 'In Review',
  'Ready to be Merged (Approved)', 'In QA', 'QA Issues',
  'Ready For Deployment',
]);
const DESIGN_TAG = 'Design';   // designer-path trigger tag (candidate id 362, UNCONFIRMED)
// "Need discussion/confirmation" is in the closed set but appears in NO
// transition: it is human-only, so any agent delta touching it is denied at
// the transition check with an explanatory reason.
const HUMAN_ONLY = 'Need discussion/confirmation';
const CLOSED_SET = new Set([...WORKFLOW, DESIGN_TAG, HUMAN_ONLY]);
const PERMANENT = new Set(['AI']);   // id 1294 -- bot-owned marker, never removed

const ALLOW_DESIGN_SWAP =
  ['1', 'true', 'yes'].includes(String(process.env.ALLOW_DESIGN_SWAP || '').toLowerCase());

const F = (...xs) => xs.slice().sort();       // canonical sorted array as swap key
const key = (rem, add) => JSON.stringify([F(...rem), F(...add)]);

const TRANSITIONS = {
  // DevLoop
  dev_claim:       [['Selected For Development'], ['In Progress']],
  dev_to_review:   [['In Progress'], ['In Review']],
  dev_release:     [['In Progress'], ['Selected For Development']],   // stale-claim repair
  // DevLoop, post-merge. Was human-only until agents were allowed to merge;
  // the authorisation for it is the ticket already carrying the CodeReview
  // approval label, which is exactly what git-guard verifies before the merge.
  dev_merged:      [['Ready to be Merged (Approved)'], ['In QA']],
  // CodeReview
  review_approved: [['In Review'], ['Ready to be Merged (Approved)']],
  // QA agent
  qa_pass:         [['In QA'], ['Ready For Deployment']],
  // Same verdict on a ticket that failed QA earlier: the QA Issues marker goes
  // with it, so a fixed ticket stops reading as broken on the board.
  qa_pass_clear:   [['In QA', 'QA Issues'], ['Ready For Deployment']],
  qa_fail:         [['In QA'], ['QA Issues', 'Selected For Development']],
  // Automation tracing a stage regression back to a ticket
  automation_reopen:     [[], ['QA Issues', 'Selected For Development']],
  automation_reopen_rfd: [['Ready For Deployment'],
                          ['QA Issues', 'Selected For Development']],
  // Designer -- GATED by ALLOW_DESIGN_SWAP until the Design-tag ruling lands
  design_to_dev:   [[DESIGN_TAG], ['Selected For Development']],
  // DELIBERATELY ABSENT (human-only): QA Issues->In QA by hand, clearing
  // 'Ready For Deployment' (that is a production release), anything touching
  // HUMAN_ONLY.
};

const ROLE_TRANSITIONS = {
  pm:           [],                              // PM's surface is create_issue
  designer:     ['design_to_dev'],
  devloop:      ['dev_claim', 'dev_to_review', 'dev_release', 'dev_merged'],
  codereview:   ['review_approved'],
  qa:           ['qa_pass', 'qa_pass_clear', 'qa_fail'],
  automation:   ['automation_reopen', 'automation_reopen_rfd'],
  orchestrator: [],                              // monitor only -- zero mutations
};

async function main() {
  const data = C.readInput();
  const tool = data.tool_name || '';
  const ti = data.tool_input || {};
  const r = C.canonicalRole(C.role());
  C.pauseCheck(tool);
  // Circuit breaker already open: refuse before spending 8s discovering it.
  C.networkCheck(tool);

  // ---- label CRUD is never an agent action --------------------------------
  if (['mcp__gitlab__create_label', 'mcp__gitlab__update_label',
       'mcp__gitlab__delete_label'].includes(tool)) {
    C.deny('One Loop agents never create, rename, or delete labels. The workflow ' +
      'label set is fixed; move state via update_issue within the machine.',
      { tool });
  }

  // ---- new tickets (PM loop, and automation's new-PM-ticket path) ---------
  if (tool === 'mcp__gitlab__create_issue') {
    if (!['pm', 'automation'].includes(r)) {
      C.deny(`Role '${r}' may not create GitLab issues. Only the PM loop ` +
        '(and the automation loop for stage regressions) creates tickets.',
        { tool });
    }
    const labels = new Set(C.asList(ti.labels));
    const wf = [...labels].filter((l) => WORKFLOW.has(l));
    const hasDesign = labels.has(DESIGN_TAG);
    const ok = (wf.length === 1 && wf[0] === 'Selected For Development' && !hasDesign) ||
               (wf.length === 0 && hasDesign);
    if (!ok) {
      C.deny('New tickets must carry exactly one routing label: ' +
        "'Selected For Development' (dev path) OR 'Design' (designer path). " +
        `Got: workflow=${wf.length ? JSON.stringify(wf.sort()) : 'none'}, Design=${hasDesign}.`,
        { tool });
    }
    if (!labels.has('AI')) {
      C.deny("New One Loop tickets must include the permanent 'AI' label (id 1294).",
        { tool });
    }
    C.feed('label_event',
      { action: 'create_issue', labels: [...labels].sort() }, { tool });
    C.allow();
  }

  if (tool !== 'mcp__gitlab__update_issue') C.allow();

  // ---- update_issue: full-replacement labels array ------------------------
  if (ti.labels === undefined || ti.labels === null) {
    C.allow();   // title/description/assignee edits pass through untouched
  }

  const iid = ti.issue_iid || process.env.ONELOOP_TICKET_IID;
  const verified = await C.issueLabelsResult(iid);
  const current = verified.labels;
  if (current === null) {
    // Fail closed in every branch -- only the instruction differs.
    const why = verified.message ? ` (${verified.message})` : '';
    if (verified.kind === 'network' || verified.kind === 'timeout' ||
        verified.kind === 'server') {
      C.deny('Cannot verify this label change, and the reason is not this ticket: ' +
        C.unreachableText(verified.kind + why) +
        ' The guard never guesses a label diff, so the swap is denied.',
        { tool, network: true, kind: verified.kind });
    }
    if (verified.kind === 'auth') {
      C.deny('Cannot verify this label change: the guard\'s read token was rejected ' +
        `by GitLab${why}. GitLab is reachable -- this is a CREDENTIAL problem the ` +
        'agent cannot fix, and retrying will fail identically. Stop, end your turn, ' +
        'and report that GITLAB_READ_TOKEN needs a human to rotate or re-scope it.',
        { tool, kind: verified.kind });
    }
    if (verified.kind === 'not_found') {
      C.deny(`Cannot verify this label change: GitLab has no issue #${iid} in ` +
        `${C.GITLAB_PROJECT}${why}. GitLab is reachable, so this is a WRONG IID, not ` +
        'an outage. Re-read the ticket you were given, set issue_iid to it, and try ' +
        'once more; if the iid is right, stop and report the mismatch.',
        { tool, kind: verified.kind });
    }
    if (verified.kind === 'no_iid') {
      C.deny('Cannot verify this label change: no issue_iid was supplied and the ' +
        'guard needs the ticket\'s current labels to diff against. Pass issue_iid ' +
        'explicitly on update_issue and retry.', { tool, kind: verified.kind });
    }
    C.deny('Cannot verify this label change: the guard needs the ticket\'s current ' +
      `labels to diff against and could not read them${why}. Retry once; if it ` +
      'fails again, stop and escalate rather than guessing the diff.',
      { tool, kind: verified.kind });
  }

  const proposed = new Set(C.asList(ti.labels));
  const add = [...proposed].filter((l) => !current.has(l));
  const rem = [...current].filter((l) => !proposed.has(l));

  if (!add.length && !rem.length) C.allow();   // no-op label write

  if (rem.some((l) => PERMANENT.has(l))) {
    C.deny("The 'AI' label (id 1294) is permanent on bot-owned tickets and must " +
      'never be removed. Include it in the labels array.', { tool });
  }

  // Persistence rule: the delta may touch ONLY the closed workflow set.
  const outside = [...add, ...rem].filter((l) => !CLOSED_SET.has(l));
  if (outside.length) {
    C.deny(`Label(s) ${JSON.stringify(outside.sort())} are outside the closed workflow set. ` +
      'Module/size/type/sprint labels persist untouched -- copy the ticket\'s ' +
      'current label set and change only the workflow state.', { tool });
  }

  if ([...add, ...rem].includes(HUMAN_ONLY)) {
    C.deny(`Swapping '${HUMAN_ONLY}' is human-only. Post your question or summary ` +
      'as a ticket comment and let a human move the ticket.', { tool });
  }

  if ([...add, ...rem].includes(DESIGN_TAG) && !ALLOW_DESIGN_SWAP) {
    C.deny("Swapping the 'Design' tag is not yet ruled machine-safe (label id " +
      'unconfirmed -- see the open decisions; set ALLOW_DESIGN_SWAP=1 only after ' +
      'a fresh ruling). Post your design-approval summary and ask the human ' +
      'design reviewer to perform the swap.', { tool });
  }

  const wfRem = rem.filter((l) => WORKFLOW.has(l) || l === DESIGN_TAG);
  const wfAdd = add.filter((l) => WORKFLOW.has(l) || l === DESIGN_TAG);

  const roleKeys = ROLE_TRANSITIONS[r] || [];
  const allowed = new Set(roleKeys.map((k) => key(TRANSITIONS[k][0], TRANSITIONS[k][1])));
  if (!allowed.has(key(wfRem, wfAdd))) {
    const pretty = roleKeys.map((k) => {
      const [from, to] = TRANSITIONS[k];
      return `${JSON.stringify(F(...from))} -> ${JSON.stringify(F(...to))}`;
    }).join('; ') || 'none';
    C.deny(`Label swap ${JSON.stringify(F(...wfRem))} -> ${JSON.stringify(F(...wfAdd))} ` +
      `is not a permitted transition for role '${r}'. Permitted swaps for this ` +
      `role: ${pretty}. Workflow labels use swap semantics: one update_issue ` +
      'call whose labels array drops the old state and adds the new one.',
      { tool });
  }

  C.feed('label_swap', { removed: F(...wfRem), added: F(...wfAdd) }, { tool });
  C.allow();
}

main().catch((err) => {
  // Fail-open on internal errors, but LOG the failure. Never crash the session.
  C.logFailure('label-guard', err);
  process.exit(0);
});
