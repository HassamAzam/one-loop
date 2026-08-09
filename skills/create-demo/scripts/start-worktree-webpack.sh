#!/bin/zsh
# Start the CRA/webpack dev server inside an ERP worktree on an alternate port,
# so a demo can be recorded without disturbing the main dev server on :8000/:3000.
#
# Usage:  start-worktree-webpack.sh <worktree-dir> [port]
#   <worktree-dir>  absolute path to the git worktree (e.g. $ERP_ROOT/.claude/worktrees/<branch-slug>)
#   [port]          dev-server port, default 3001
#
# No secrets: this script only sets CRA environment toggles.
WORKTREE_DIR="${1:?usage: start-worktree-webpack.sh <worktree-dir> [port]}"
DEMO_PORT="${2:-3001}"
cd "$WORKTREE_DIR" || exit 1
export PORT="$DEMO_PORT" WDS_SOCKET_PORT="$DEMO_PORT" CI=true BROWSER=none
exec npm start
