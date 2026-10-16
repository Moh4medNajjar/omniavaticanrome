#!/bin/sh
# Keeps the sniper running: restarts it if it crashes, stops on a clean exit
# (Ctrl+C or menu option 0). Jobs are restored from state.json on every start.
cd "$(dirname "$0")" || exit 1
# Node comes from nvm, which a plain /bin/sh shell (the tmux pane, cron) does not load.
# Without this, every start failed with "node: not found" on 2026-10-15 and the bot
# stayed down for 5.5 minutes. With several versions, the last folder in name order wins.
if ! command -v node >/dev/null 2>&1; then
  for d in "$HOME"/.nvm/versions/node/*/bin; do
    [ -x "$d/node" ] && NODE_DIR="$d"
  done
  [ -n "${NODE_DIR:-}" ] && PATH="$NODE_DIR:$PATH" && export PATH
fi
command -v node >/dev/null 2>&1 || { echo "node not found (not on PATH, not in ~/.nvm)"; exit 1; }
until node --env-file=.env sniper.js; do
  echo "sniper stopped unexpectedly — restarting in 3s (Ctrl+C to cancel)"
  sleep 3
done
