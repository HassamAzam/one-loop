#!/usr/bin/env python3
"""Read-path helper for the slack-agent skill.

The bundled Slack MCP server can neither discover bot channel membership nor do
incremental history polling (no `oldest` param), so those two calls live here.
Writes (post / react) go through the MCP tools instead, so they stay visible in
the session transcript.

Token is read from ~/.claude.json and is never printed.

Usage:
  slack_api.py discover
  slack_api.py history <channel_id> [oldest_ts]
  slack_api.py thread  <channel_id> <thread_ts>
"""
import json
import os
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

API = "https://slack.com/api/"
CFG = os.path.expanduser("~/.claude.json")

# Network blips (DNS, TLS handshake, 5xx) are common enough on a VPN that a single
# failure must not look like a real fault. Retry in-process first; only a persistent
# failure surfaces, and it is tagged TRANSIENT: so the watcher can rate-limit it
# instead of alarming like it does for a revoked token or a lost scope.
ATTEMPTS = 3
BACKOFF = 1.5


def token():
    """Read the claudelocal bot token from the Claude config. Never log the result."""
    with open(CFG) as f:
        return json.load(f)["mcpServers"]["slack"]["env"]["SLACK_BOT_TOKEN"]


class SlackError(Exception):
    """A Slack API call returned ok=false; `code` carries the raw error string.

    These are definitive and need a human: missing_scope, invalid_auth, not_in_channel.
    """

    def __init__(self, method, code):
        """Build the error from the failing method name and Slack's error code."""
        self.code = code
        super().__init__("slack api error on %s: %s" % (method, code))


class SlackTransient(Exception):
    """Network, DNS, TLS or 5xx failure that survived every retry. Try again later."""


def call(method, **params):
    """Call a Slack Web API method and return its payload.

    Raises SlackError when Slack rejects the request, and SlackTransient when the
    network never answered. Callers must treat those two very differently.
    """
    url = API + method
    if params:
        url += "?" + urllib.parse.urlencode(params)
    last = None
    for attempt in range(ATTEMPTS):
        try:
            req = urllib.request.Request(url, headers={"Authorization": "Bearer " + token()})
            with urllib.request.urlopen(req, timeout=30) as r:
                data = json.load(r)
            break
        except urllib.error.HTTPError as e:
            # 429 and 5xx are worth retrying; a 4xx will not fix itself.
            if e.code != 429 and e.code < 500:
                raise SlackTransient("http %s on %s" % (e.code, method)) from e
            last = e
        except (urllib.error.URLError, OSError) as e:
            # Covers DNS failure, unreachable network, socket and TLS timeouts.
            last = e
        if attempt < ATTEMPTS - 1:
            time.sleep(BACKOFF * (attempt + 1))
    else:
        raise SlackTransient("%s: %s" % (type(last).__name__, last))
    if not data.get("ok"):
        raise SlackError(method, data.get("error"))
    return data


def user_names(ids):
    """Resolve user ids to display names, tolerating lookup failures."""
    out = {}
    for uid in {i for i in ids if i}:
        try:
            p = call("users.info", user=uid)["user"]
            out[uid] = p.get("real_name") or p.get("name") or uid
        except SlackError:
            out[uid] = uid
    return out


def me():
    """Return this token's (bot_user_id, bot_id), used to filter the bot's own posts."""
    a = call("auth.test")
    return a["user_id"], a["bot_id"]


def cmd_discover():
    """List channels the bot is in, private ones included when scopes allow.

    users.conversations rejects the whole call with missing_scope if ANY requested
    type is ungranted, so fall back to public-only rather than returning nothing.
    """
    bot_uid, _ = me()
    chans, warning = [], None
    for types in ("public_channel,private_channel", "public_channel"):
        try:
            chans = call("users.conversations", types=types, limit=200)["channels"]
            if "private_channel" not in types:
                warning = ("missing groups:read — private channels are invisible; "
                           "add groups:read + groups:history and reinstall the app")
            break
        except SlackError as e:
            if e.code != "missing_scope":
                raise
    out = {
        "bot_user_id": bot_uid,
        "channels": [{"id": c["id"], "name": c.get("name"),
                      "private": bool(c.get("is_private"))} for c in chans],
    }
    if warning:
        out["warning"] = warning
    print(json.dumps(out, indent=2))


def _clean(messages, bot_uid, bot_id):
    """Drop the bot's own posts and join/leave noise, oldest first."""
    keep = []
    for m in messages:
        if m.get("bot_id") == bot_id or m.get("user") == bot_uid:
            continue
        if m.get("subtype") in ("channel_join", "channel_leave", "channel_topic",
                                "channel_purpose", "bot_message"):
            continue
        keep.append(m)
    keep.sort(key=lambda m: float(m["ts"]))
    return keep


def _render(messages):
    """Flatten messages to the fields the loop needs, with author names resolved."""
    names = user_names([m.get("user") for m in messages])
    return [{
        "ts": m["ts"],
        "user": m.get("user"),
        "user_name": names.get(m.get("user"), m.get("user")),
        "text": m.get("text", ""),
        "thread_ts": m.get("thread_ts"),
        "reply_count": m.get("reply_count", 0),
    } for m in messages]


def cmd_history(channel, oldest=None):
    """Print top-level channel messages newer than `oldest`. Excludes thread replies."""
    bot_uid, bot_id = me()
    params = {"channel": channel, "limit": 200, "inclusive": "false"}
    if oldest:
        params["oldest"] = oldest
    msgs = call("conversations.history", **params)["messages"]
    out = _render(_clean(msgs, bot_uid, bot_id))
    print(json.dumps({"channel": channel, "count": len(out), "messages": out}, indent=2))


def cmd_thread(channel, thread_ts):
    """Print every reply in one thread — the only way to see in-thread iteration."""
    bot_uid, bot_id = me()
    msgs = call("conversations.replies", channel=channel, ts=thread_ts, limit=200)["messages"]
    out = _render(_clean(msgs, bot_uid, bot_id))
    print(json.dumps({"channel": channel, "thread_ts": thread_ts,
                      "count": len(out), "messages": out}, indent=2))


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        raise SystemExit(__doc__)
    verb, rest = args[0], args[1:]
    try:
        if verb == "discover":
            cmd_discover()
        elif verb == "history":
            cmd_history(*rest)
        elif verb == "thread":
            cmd_thread(*rest)
        else:
            raise SystemExit("unknown verb %r\n%s" % (verb, __doc__))
    except SlackTransient as e:
        # Tagged so the watcher can rate-limit these instead of alarming.
        raise SystemExit("TRANSIENT: %s" % e)
    except SlackError as e:
        raise SystemExit(str(e))
