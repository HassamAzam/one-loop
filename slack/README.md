# Slack layer — one app per persona

Every loop speaks in Slack under its own bot identity, so a human scanning a
channel can tell *which agent did what* at a glance. Seven apps, five
channels, one interactive (Socket Mode) endpoint, one shared SQLite `gates`
table. The persona apps are dumb pipes — plain `chat.postMessage` calls from
the supervisor layer. **Loop agents never call Slack and never hold tokens**;
a prompt-injected agent has no way to post — it can only return text that the
supervisor formats into fixed templates.

| App | Persona for | Manifest | Extra scopes | Socket Mode |
|---|---|---|---|---|
| `one-loop-pm` | PM loop | `manifests/one-loop-pm.yml` | — | no |
| `one-loop-designer` | Designer loop | `manifests/one-loop-designer.yml` | `channels:history`, `files:write` | no |
| `one-loop-dev` | DevLoop | `manifests/one-loop-dev.yml` | — | no |
| `one-loop-review` | CodeReview loop | `manifests/one-loop-review.yml` | — | no |
| `one-loop-qa` | QA agent | `manifests/one-loop-qa.yml` | — | no |
| `one-loop-automation` | Automation loop | `manifests/one-loop-automation.yml` | — | no |
| `one-loop-monitor` | Orchestrator/announcer **and** the approver app | `manifests/one-loop-monitor.yml` | `channels:history`, `reactions:read`, `app_mentions:read` | **yes** |

The existing `claudelocal` app (bot `U0BMZ8KV0BW`) is **not** part of One
Loop — it stays on Hassam's interactive sessions. Do not repurpose it.

All worker apps carry `chat:write` + `channels:read` + `channels:join` (the
join scope lets `bootstrap-join.js` self-join each bot into the public
channels — `chat:write` alone does not put a bot in a channel).

## 1. Create the seven apps

For each file in `manifests/`:

1. Open <https://api.slack.com/apps> → **Create New App** → **From a manifest**.
2. Pick the Arbisoft workspace, paste the YAML, create.
3. **Install to Workspace** (this is the OAuth consent step).
4. **OAuth & Permissions** → copy the **Bot User OAuth Token** (`xoxb-…`).
5. **Display Information** → set a distinct avatar/emoji per app (manifests
   cannot carry the image). This is what makes `#oneloop-feed` scannable.

For `one-loop-monitor` additionally:

6. **Basic Information → App-Level Tokens → Generate Token**, scope
   `connections:write` → copy the `xapp-…` token. (Socket Mode means no
   `request_url` anywhere — nothing needs a public URL, which is exactly right
   for the Mac now and the 172.30.1.229 server later.)

Free-plan note: Slack's free tier caps a workspace at 10 integrations;
`claudelocal` + 7 new apps fits, but check before creating. On a paid plan
this is a non-issue.

## 2. Put the tokens in `.env` (names only — never commit values)

Add to `~/Documents/one-loop/.env` (`chmod 600`):

```
SLACK_BOT_TOKEN_PM=
SLACK_BOT_TOKEN_DESIGNER=
SLACK_BOT_TOKEN_DEV=
SLACK_BOT_TOKEN_REVIEW=
SLACK_BOT_TOKEN_QA=
SLACK_BOT_TOKEN_AUTOMATION=
SLACK_BOT_TOKEN_MONITOR=
SLACK_APP_TOKEN_MONITOR=          # xapp-, monitor only (Socket Mode)
APPROVER_USER_IDS=                # comma-separated Slack user ids, e.g. U…,U…
```

`SLACK_TOKEN_PM` / `SLACK_TOKEN_DEV` / … are accepted as aliases by
`post.js`, but the `SLACK_BOT_TOKEN_*` names above are canonical. Tokens are
loaded by `dotenv` in supervisor-side processes only and never enter any
agent session, prompt, or transcript.

## 3. Create the channels, fill `config/slack-channels.json`

Create four **public** channels by hand (30 seconds): `#oneloop-feed`,
`#oneloop-design`, `#oneloop-approvals`, `#oneloop-alerts`. The fifth,
`oneloop-management`, already exists. Public is a deliberate choice — anyone on
the team can audit the agents.

Grab each channel id (open the channel → channel name → **About** tab →
bottom of the modal, `C0…`) and fill `config/slack-channels.json`:

```json
{ "feed": "C…", "design": "C…", "approvals": "C…", "alerts": "C…", "management": "C…" }
```

The plan-era env vars (`ONELOOP_FEED_CHANNEL`, `ONELOOP_DESIGN_CHANNEL`,
`ONELOOP_APPROVALS_CHANNEL`, `ONELOOP_ALERTS_CHANNEL`,
`ONELOOP_MANAGEMENT_CHANNEL`) override the JSON when set.

## 4. Join the bots to the channels

```
node slack/bootstrap-join.js
```

Self-joins all seven bots into every configured public channel via
`conversations.join`. If `oneloop-management` (or anything) is private there is no
API self-join — `/invite @one-loop-monitor` etc. by hand.

## 5. Fill the human roster

`config/humans.json` (flat map, real Slack user ids — used for gate
@mentions and, together with `APPROVER_USER_IDS`, as the approver allowlist):

```json
{ "owner": "U…", "merge": "U…", "deploy": "U…",
  "design_review": "U…", "qa_cases": "U…", "ws_go_ahead": "U…" }
```

(`design_review` → Nouman, `qa_cases` → QA lead, `owner` → Hassam.)

## 6. Run the approver

```
tsx slack/approver.ts
```

Long-running Socket Mode process (launchd label `com.oneloop.approver`). It:

- handles the Approve/Reject buttons on gate messages (5 gates:
  `design_review`, `qa_cases`, `merge`, `deploy`, `ws_go_ahead`), writes the
  decision `{gate, ticket, decision, actor, ts}` to the SQLite `gates` table,
  and edits the message to strip the buttons (a gate can never double-fire);
- rejects clicks from anyone not in the allowlist (ephemeral notice);
- applies the same approve/reject semantics to ✅ / ❌ **reactions** on gate
  messages from allowlisted users (live event + a 60 s sweep);
- mirrors every public-channel message into `slack_messages` (loops read the
  mirror, never the Slack API);
- answers `@one-loop-monitor` mentions with the pending-gate list.

Zero-extra-runtime fallback while the approver is down:

```
tsx slack/approver.ts --poll          # one reactions.get sweep over undecided gates
```

Open a gate from a shell / another runner:

```
tsx slack/approver.ts --post-gate design_review 8441 "Mockups v2 ready in #oneloop-design"
```

Waiting on a gate is a plain SQLite poll (no Slack API):

```sql
SELECT decision, actor, decided_at FROM gates
WHERE gate = :gate AND ticket = :ticket AND decided_at IS NOT NULL
ORDER BY id DESC LIMIT 1;
```

## 7. Smoke test

```
node -e "require('./slack/post.js').postStatus('devloop','8441','smoke test — ignore').then(r=>console.log(r.ts))"
node -e "require('./slack/post.js').postAlert('smoke alert — ignore',[]).then(r=>console.log(r.ts))"
```

Run the first line twice: the second run must **edit** the same message, not
post a new one.

## Design notes / deviations from the plan draft

- **Status roots are monitor-owned.** `chat.update` only works on the posting
  app's own messages, and a ticket's status root is updated by several loops
  over its life (pm → designer → dev → review → qa) — per-persona roots would
  fail with `cant_update_message` on the first cross-loop edit. So
  `postStatus()` posts/edits the root under the monitor token with a
  `· <loop>` attribution suffix, while each persona speaks in its own voice
  in the ticket thread via `postThread()`.
- **Web API calls are form-encoded**, not JSON: read methods
  (`reactions.get`, `conversations.*`) reject JSON bodies, while write
  methods accept both. Nested values (`blocks`) are JSON-stringified params.
- `slack/db.js` creates only the tables this layer touches (`gates`,
  `slack_threads`, `slack_messages`) with schemas identical to the monitor's
  canonical db module — `CREATE TABLE IF NOT EXISTS` keeps the two in
  agreement whichever loads first.
- Rate limits: `chat.postMessage` is ~1 msg/s/channel; the design stays far
  under it (one line per iteration, edit-don't-repost, coalesced alerts).
  `slackCall` honors `Retry-After` at most twice and then throws — a failed
  Slack call must never block the GitLab-side state machine (Slack is the
  window, not the engine).
