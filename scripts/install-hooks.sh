#!/bin/sh
# install-hooks.sh -- idempotently merge One Loop's guardrail hooks block
# (hooks/hooks.settings.json) into ~/.claude/settings.json.
#
# - Backs up settings.json first (timestamped copy next to it).
# - Idempotent: any previously installed One Loop hook entries (recognized by
#   "one-loop/hooks" in the command) are stripped before ours are re-added, so
#   running twice never duplicates and upgrades in place.
# - Refuses to touch an unparseable settings.json.
# - If this repo lives somewhere other than ~/Documents/one-loop, hook command
#   paths are rewritten to the actual location automatically.
#
# Requires: jq (brew install jq). Reverse with scripts/uninstall-hooks.sh.
set -eu

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$SCRIPT_DIR/.." && pwd)
HOOKS_JSON="$ROOT/hooks/hooks.settings.json"
CANON_ROOT="/Users/hassam.azam/Documents/one-loop"   # path baked into hooks.settings.json
SETTINGS="${CLAUDE_SETTINGS:-$HOME/.claude/settings.json}"

command -v jq >/dev/null 2>&1 || {
  echo "ERROR: jq is required (brew install jq)." >&2; exit 1; }
[ -f "$HOOKS_JSON" ] || {
  echo "ERROR: $HOOKS_JSON not found." >&2; exit 1; }
jq empty "$HOOKS_JSON" || {
  echo "ERROR: $HOOKS_JSON is not valid JSON." >&2; exit 1; }

mkdir -p "$(dirname "$SETTINGS")"
if [ ! -f "$SETTINGS" ]; then
  printf '{}\n' > "$SETTINGS"
  echo "Created empty $SETTINGS"
fi
jq empty "$SETTINGS" || {
  echo "ERROR: $SETTINGS is not valid JSON; fix it manually first (refusing to overwrite)." >&2
  exit 1; }

BACKUP="$SETTINGS.oneloop-backup-$(date +%Y%m%d-%H%M%S)-$$"
cp -p "$SETTINGS" "$BACKUP"
echo "Backed up $SETTINGS -> $BACKUP"

TMP=$(mktemp "${TMPDIR:-/tmp}/oneloop-settings.XXXXXX")
trap 'rm -f "$TMP"' EXIT

jq --slurpfile ours "$HOOKS_JSON" \
   --arg from "$CANON_ROOT" \
   --arg to "$ROOT" '
  # Our block, with hook paths rewritten to the actual repo location
  # (split/join = literal string replace, no regex surprises).
  ($ours[0].hooks
    | walk(if type == "string" then (split($from) | join($to)) else . end)
  ) as $o
  # Strip any previously installed One Loop entries, drop emptied groups/keys.
  | ((.hooks // {})
      | with_entries(
          .value |= (
            map(.hooks |= map(select(((.command // "") | contains("one-loop/hooks")) | not)))
            | map(select((.hooks | length) > 0))
          )
        )
      | with_entries(select((.value | length) > 0))
    ) as $clean
  # Append ours per event key.
  | .hooks = (reduce ($o | keys_unsorted[]) as $k
      ($clean; .[$k] = ((.[$k] // []) + $o[$k])))
' "$SETTINGS" > "$TMP"

jq empty "$TMP" || {
  echo "ERROR: merge produced invalid JSON; $SETTINGS left untouched." >&2; exit 1; }
mv "$TMP" "$SETTINGS"
trap - EXIT

COUNT=$(jq '[.hooks[][] | .hooks[] | select((.command // "") | contains("one-loop/hooks"))] | length' "$SETTINGS")
echo "Installed $COUNT One Loop hook command(s) into $SETTINGS"
echo "Hook scripts dir: $ROOT/hooks (role-gated: no-ops unless ONELOOP_ROLE is set)"
echo "Uninstall with:   $SCRIPT_DIR/uninstall-hooks.sh"
