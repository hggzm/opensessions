#!/usr/bin/env bash
# opensessions agent-picker — create a new agent session
# Called from the TUI with agent type as argument
#
# Usage: agent-picker.sh <agent-type> [working-directory]
# Agent types: copilot-cli, claude-code
#
# Creates a new tmux session running the selected agent CLI

AGENT_TYPE="${1:-copilot-cli}"
WORK_DIR="${2:-$HOME}"

# Generate session name from agent type + timestamp
SESSION_NAME="${AGENT_TYPE}-$(date +%s | tail -c 5)"

case "$AGENT_TYPE" in
  copilot-cli)
    CMD="gh copilot"
    ;;
  claude-code)
    CMD="claude"
    ;;
  *)
    echo "Unknown agent type: $AGENT_TYPE"
    exit 1
    ;;
esac

# Verify the command exists
BINARY=$(echo "$CMD" | awk '{print $1}')
if ! command -v "$BINARY" &>/dev/null; then
  echo "$BINARY not found in PATH"
  exit 1
fi

# Create new tmux session with the agent
tmux new-session -d -s "$SESSION_NAME" -c "$WORK_DIR"
tmux send-keys -t "$SESSION_NAME" "$CMD" Enter

# Switch to the new session
tmux switch-client -t "$SESSION_NAME"
