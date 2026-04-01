#!/usr/bin/env bash
# OpenSessions launcher — creates tmux session with server + TUI + Copilot CLI
# Usage: bash ~/code/bucket/opensessions/launch.sh

export PATH="$HOME/.bun/bin:$PATH"
cd ~/code/bucket/opensessions || exit 1

# Show existing agent sessions that will be preserved
existing=$(tmux list-sessions -F "#{session_name}" 2>/dev/null | grep -v "^os$" || true)
if [ -n "$existing" ]; then
  echo "Preserving existing sessions: $existing"
fi

# Kill only the os session (server+sidebar), preserve agent sessions
tmux kill-session -t os 2>/dev/null

# Create session with server in window 0
tmux new-session -d -s os -n server
tmux send-keys -t os:server "export PATH=$HOME/.bun/bin:\$PATH && cd ~/code/bucket/opensessions && bun run start:server" Enter

# Wait for server to start
echo "Waiting for server..."
sleep 4

# Verify server
if curl -sf http://127.0.0.1:7391/ >/dev/null 2>&1; then
  echo "Server is up on :7391"
else
  echo "Warning: server may not be ready yet"
fi

# Create copilot window and split: left=sidebar, right=shell placeholder
tmux new-window -t os -n copilot
tmux split-window -h -t os:copilot -l 75%

# Left pane (0) = TUI sidebar
tmux send-keys -t os:copilot.0 "export PATH=$HOME/.bun/bin:\$PATH && cd ~/code/bucket/opensessions && bun run start:tui" Enter

# Create initial copilot as a SEPARATE tmux session (proper agent session)
tmux new-session -d -s copilot-init -c ~/code/unified-dashboard
tmux send-keys -t copilot-init "gh copilot" Enter
sleep 1

# Swap initial copilot pane into the right slot
tmux swap-pane -s copilot-init:0.0 -t os:copilot.1

# Tell the TUI which session was pre-loaded (critical for swap tracking)
tmux set-environment -g OPENSESSIONS_LAST_SWAP "copilot-init"

# Focus on right pane (copilot)
tmux select-window -t os:copilot
tmux select-pane -t os:copilot.1
tmux refresh-client

echo "Attaching to tmux..."
echo "Controls: Ctrl+b d=detach, Ctrl+b arrows=switch panes, Ctrl+b 0=server logs"

# Attach
exec tmux attach -t os
