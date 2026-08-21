#!/usr/bin/env bash
# scripts/provision-tokens.sh — mint the fleet's GitLab identities for a project.
#
# WHY THIS EXISTS
# One Loop acts on GitLab as BOTS, never as you: a project access token creates a
# project_<id>_bot_<hash> user, so pushes, MRs, comments and label swaps are
# attributable to the fleet and revocable one loop at a time. Project access
# tokens are project-scoped, so moving the fleet to a different project means
# minting a new set — which is exactly what this does.
#
# It prints no token values, ever: each one goes straight into .env (mode 600).
#
# USAGE
#   scripts/provision-tokens.sh [project_path] [days]
#
# The admin credential is read from $GITLAB_ADMIN_TOKEN, or — failing that —
# from the gitlab MCP server registered with Claude Code on this machine
# (`claude mcp get gitlab`), which is the same personal token you already use.
# You need Maintainer or Owner on the project to mint tokens for it.
#
# ROLES (least privilege that still works):
#   devloop     Developer  pushes ticket branches, opens MRs, merges them, promotes
#   codereview  Reporter   MR discussion notes + the approval label swap
#   qa          Reporter   ticket notes + the QA label swaps
#   pm          Reporter   creates/edits tickets
#   designer    Reporter   design notes
#   monitor     Reporter   read-only; also used as GITLAB_READ_TOKEN by the guards
set -euo pipefail

PROJECT="${1:-arbisoft/workstreamai}"
DAYS="${2:-90}"
HOST="${GITLAB_HOST_URL:-https://gitlab.arbisoft.com}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT/.env"

admin_token() {
  if [ -n "${GITLAB_ADMIN_TOKEN:-}" ]; then printf '%s' "$GITLAB_ADMIN_TOKEN"; return; fi
  # The MCP registration holds the same personal token; reuse it rather than
  # asking you to paste a secret into a terminal that keeps history.
  claude mcp get gitlab 2>/dev/null \
    | sed -n 's/.*GITLAB_PERSONAL_ACCESS_TOKEN=\([^ ]*\).*/\1/p' | head -1
}

TOKEN="$(admin_token)"
if [ -z "$TOKEN" ]; then
  echo "No admin credential. Set GITLAB_ADMIN_TOKEN=<your gitlab PAT with api scope> and re-run." >&2
  exit 2
fi

api() { curl -sS --fail-with-body -H "PRIVATE-TOKEN: $TOKEN" "$@"; }

PROJECT_ENC="$(printf '%s' "$PROJECT" | sed 's|/|%2F|g')"
PID="$(api "$HOST/api/v4/projects/$PROJECT_ENC" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')"
EXPIRES="$(python3 -c "import datetime;print((datetime.date.today()+datetime.timedelta(days=$DAYS)).isoformat())")"
echo "project $PROJECT (id $PID), tokens expire $EXPIRES"

# env key : token name : access level (30=Developer, 20=Reporter)
SPECS=(
  "GITLAB_TOKEN_DEV:oneloop-dev:30"
  "GITLAB_TOKEN_REVIEW:oneloop-review:20"
  "GITLAB_TOKEN_QA:oneloop-qa:20"
  "GITLAB_TOKEN_PM:oneloop-pm:20"
  "GITLAB_TOKEN_DESIGNER:oneloop-designer:20"
  "GITLAB_TOKEN_MONITOR:oneloop-monitor:20"
)

python3 - "$ENV_FILE" "$HOST" "$PID" "$EXPIRES" "$TOKEN" "${SPECS[@]}" <<'PY'
import json, re, sys, urllib.request, pathlib

env_file, host, pid, expires, admin = sys.argv[1:6]
specs = [s.split(':') for s in sys.argv[6:]]

def call(method, path, body=None):
    req = urllib.request.Request(f'{host}/api/v4{path}', method=method,
                                 headers={'PRIVATE-TOKEN': admin,
                                          'Content-Type': 'application/json'},
                                 data=json.dumps(body).encode() if body else None)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)

minted = {}
dev_user_id = None
for env_key, name, level in specs:
    created = call('POST', f'/projects/{pid}/access_tokens', {
        'name': name, 'scopes': ['api'], 'access_level': int(level), 'expires_at': expires,
    })
    minted[env_key] = created['token']          # never printed
    if env_key == 'GITLAB_TOKEN_DEV':
        dev_user_id = created.get('user_id')
    print(f"  minted {name:18s} access_level={level}")

# The COMMIT author must be the bot too, or the work reads as Hassam's even
# though a bot token pushed it. The bot's @noreply address is derived from its
# username, which only exists once the token is created.
author_email = None
if dev_user_id:
    try:
        u = call('GET', f'/users/{dev_user_id}')
        domain = host.split('//', 1)[-1].split('/')[0]
        author_email = f"{u['username']}@noreply.{domain}"
    except Exception as e:                       # non-fatal: the tokens still work
        print(f"  (could not resolve the bot's noreply address: {e})")

# The shared fallback + the guards' read token. One write of the file, so a
# failure above leaves .env untouched rather than half-updated.
minted['GITLAB_TOKEN'] = minted['GITLAB_TOKEN_DEV']
minted['GITLAB_READ_TOKEN'] = minted['GITLAB_TOKEN_MONITOR']
if author_email:
    minted['ONELOOP_GIT_AUTHOR_EMAIL'] = author_email

p = pathlib.Path(env_file)
s = p.read_text()
for k, v in minted.items():
    pat = re.compile(rf'^{re.escape(k)}=.*$', re.M)
    s = pat.sub(lambda _m, v=v: f'{k}={v}', s, count=1) if pat.search(s) \
        else s.rstrip('\n') + f'\n{k}={v}\n'
p.write_text(s)
p.chmod(0o600)
print(f"wrote {len(minted)} value(s) into {env_file} (mode 600)"
      + (f"; commit author {author_email}" if author_email else ""))
PY

echo
echo "Done. Restart the fleet so it picks the new identities up:  npm run up"
