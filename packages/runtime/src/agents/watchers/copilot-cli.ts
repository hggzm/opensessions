/**
 * GitHub Copilot CLI agent watcher
 *
 * Watches ~/.copilot/session-state/ for JSONL event files,
 * determines agent status from session events, and emits events
 * mapped to mux sessions via the project directory from session.start.
 *
 * Directory structure: ~/.copilot/session-state/<uuid>/events.jsonl
 * Each session also has workspace.yaml with cwd and summary.
 *
 * ## Copilot CLI Session Events (observed v0.0.420+)
 *
 * Each events.jsonl file represents one Copilot CLI session. Entries are
 * appended as the session progresses. The `type` field determines the event:
 *
 * ### Session lifecycle
 *   - `session.start`     â€” session opened (has context.cwd, model, etc.)
 *   - `session.resume`    â€” session resumed from previous state
 *   - `session.idle`      â€” agent is idle, waiting for user input
 *   - `session.shutdown`  â€” session ended normally
 *   - `session.error`     â€” session-level error
 *   - `session.task_complete` â€” task finished
 *
 * ### User interaction
 *   - `user.message`      â€” user sent a prompt â†’ running
 *
 * ### Assistant activity
 *   - `assistant.turn_start` â€” model began processing â†’ running
 *   - `assistant.message`    â€” model response (may include toolRequests)
 *   - `assistant.turn_end`   â€” model finished a turn â†’ done
 *
 * ### Tool execution
 *   - `tool.execution_start`    â€” tool started â†’ running
 *   - `tool.execution_complete` â€” tool finished
 *
 * ### Subagent
 *   - `subagent.started`   â€” subagent spawned â†’ running
 *   - `subagent.completed` â€” subagent finished
 *   - `subagent.failed`    â€” subagent errored
 *
 * ### Abort
 *   - `abort` â€” user cancelled â†’ interrupted
 *
 * ### Status mapping:
 *   - session.start / session.resume â†’ "running"
 *   - user.message â†’ "running"
 *   - assistant.turn_start â†’ "running"
 *   - assistant.message with toolRequests â†’ "running"
 *   - assistant.turn_end â†’ "done"
 *   - session.idle â†’ "idle"
 *   - session.shutdown â†’ "done"
 *   - session.task_complete â†’ "done"
 *   - session.error â†’ "error"
 *   - abort â†’ "interrupted"
 *   - tool.execution_start â†’ "running"
 *   - subagent.started â†’ "running"
 */

import { watch, type FSWatcher } from "fs";
import { readdir, stat, readFile } from "fs/promises";
import { join, basename } from "path";
import { homedir } from "os";
import type { AgentStatus } from "../../contracts/agent";
import type { AgentWatcher, AgentWatcherContext } from "../../contracts/agent-watcher";

// --- Types ---

interface SessionEvent {
  type?: string;
  data?: {
    sessionId?: string;
    content?: string;
    context?: {
      cwd?: string;
      gitRoot?: string;
      branch?: string;
      repository?: string;
    };
    toolRequests?: unknown[];
    [key: string]: unknown;
  };
  id?: string;
  timestamp?: string;
  parentId?: string | null;
}

interface SessionState {
  status: AgentStatus;
  fileSize: number;
  threadName?: string;
  projectDir?: string;
  sessionId?: string;
  lastGrowthAt?: number;
}

const POLL_MS = 2000;
const STALE_MS = 5 * 60 * 1000;

// --- Status detection ---

/**
 * Returns the AgentStatus implied by a session event, or null if the event
 * should not change the current status.
 */
export function determineStatus(event: SessionEvent): AgentStatus | null {
  switch (event.type) {
    case "session.start":
    case "session.resume":
      return "running";

    case "user.message":
      return "running";

    case "assistant.turn_start":
      return "running";

    case "assistant.message":
      // If message has tool requests, agent is still working
      if (event.data?.toolRequests && event.data.toolRequests.length > 0) {
        return "running";
      }
      // Plain text response â€” still running (turn_end marks completion)
      return "running";

    case "assistant.turn_end":
      return "done";

    case "tool.execution_start":
    case "tool.user_requested":
    case "subagent.started":
      return "running";

    case "tool.execution_complete":
    case "subagent.completed":
      // Tool/subagent finished but turn may continue â€” stay running
      return "running";

    case "subagent.failed":
      return "error";

    case "session.idle":
      return "idle";

    case "session.shutdown":
    case "session.task_complete":
      return "done";

    case "session.error":
      return "error";

    case "abort":
      return "interrupted";

    // Events that don't change status
    case "session.model_change":
    case "session.mode_changed":
    case "session.plan_changed":
    case "session.title_changed":
    case "session.info":
    case "session.warning":
    case "session.context_changed":
    case "session.usage_info":
    case "session.compaction_start":
    case "session.compaction_complete":
    case "session.workspace_file_changed":
    case "session.import_legacy":
    case "session.handoff":
    case "session.truncation":
    case "session.snapshot_rewind":
    case "assistant.intent":
    case "assistant.reasoning":
    case "assistant.reasoning_delta":
    case "assistant.streaming_delta":
    case "assistant.message_delta":
    case "assistant.usage":
    case "tool.execution_partial_result":
    case "tool.execution_progress":
    case "pending_messages.modified":
    case "skill.invoked":
    case "subagent.selected":
    case "subagent.deselected":
    case "hook.start":
    case "hook.end":
    case "system.message":
      return null;

    default:
      return null;
  }
}

// --- Watcher ---

export class CopilotCliAgentWatcher implements AgentWatcher {
  readonly name = "copilot-cli";
  private ctx: AgentWatcherContext | null = null;
  private states = new Map<string, SessionState>();
  private dirWatcher: FSWatcher | null = null;
  private fileWatchers = new Map<string, FSWatcher>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  private get baseDir(): string {
    return join(
      process.env.COPILOT_HOME ?? join(homedir(), ".copilot"),
      "session-state",
    );
  }

  start(ctx: AgentWatcherContext): void {
    this.ctx = ctx;
    this.seedScan();
    this.startDirWatch();
    this.pollTimer = setInterval(() => this.pollScan(), POLL_MS);
  }

  stop(): void {
    this.stopped = true;
    this.dirWatcher?.close();
    this.dirWatcher = null;
    for (const w of this.fileWatchers.values()) w.close();
    this.fileWatchers.clear();
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  // --- Initial scan ---

  private async seedScan(): Promise<void> {
    try {
      const dirs = await readdir(this.baseDir).catch(() => []);
      for (const dir of dirs) {
        await this.processSessionDir(dir);
      }
    } catch {}
  }

  // --- Directory watcher ---

  private startDirWatch(): void {
    try {
      this.dirWatcher = watch(this.baseDir, { persistent: false }, (_event, filename) => {
        if (this.stopped || !filename) return;
        this.processSessionDir(filename);
      });
    } catch {}
  }

  // --- File watcher per session ---

  private watchEventsFile(sessionId: string, filePath: string): void {
    if (this.fileWatchers.has(sessionId)) return;
    try {
      const watcher = watch(filePath, { persistent: false }, () => {
        if (this.stopped) return;
        this.processEventsFile(sessionId, filePath);
      });
      this.fileWatchers.set(sessionId, watcher);
    } catch {}
  }

  // --- Poll for changes ---

  private async pollScan(): Promise<void> {
    if (this.stopped) return;
    try {
      const dirs = await readdir(this.baseDir).catch(() => []);
      for (const dir of dirs) {
        const eventsPath = join(this.baseDir, dir, "events.jsonl");
        await this.processEventsFile(dir, eventsPath);
      }
    } catch {}

    // Prune stale sessions
    const now = Date.now();
    for (const [sessionId, s] of this.states) {
      if (
        (s.status === "running") &&
        s.lastGrowthAt &&
        now - s.lastGrowthAt > STALE_MS
      ) {
        this.emitEvent(sessionId, s, "stale" as AgentStatus);
        this.states.delete(sessionId);
        const fw = this.fileWatchers.get(sessionId);
        if (fw) {
          fw.close();
          this.fileWatchers.delete(sessionId);
        }
      }
    }
  }

  // --- Process a session directory ---

  private async processSessionDir(sessionId: string): Promise<void> {
    const sessionDir = join(this.baseDir, sessionId);
    const eventsPath = join(sessionDir, "events.jsonl");
    await this.processEventsFile(sessionId, eventsPath);
    this.watchEventsFile(sessionId, eventsPath);
  }

  // --- Process events.jsonl ---

  private async processEventsFile(sessionId: string, filePath: string): Promise<void> {
    if (this.stopped || !this.ctx) return;

    let fileInfo: { size: number };
    try {
      fileInfo = await stat(filePath);
    } catch {
      return; // File doesn't exist yet
    }

    const existing = this.states.get(sessionId);
    if (existing && existing.fileSize === fileInfo.size) return; // No change

    const readFrom = existing?.fileSize ?? 0;
    const now = Date.now();

    try {
      // Read only new bytes
      const buf = Buffer.alloc(fileInfo.size - readFrom);
      const fh = Bun.file(filePath);
      const slice = fh.slice(readFrom, fileInfo.size);
      const text = await slice.text();

      if (!text.trim()) return;

      const lines = text.trim().split("\n");
      let status: AgentStatus | null = null;
      let projectDir = existing?.projectDir;
      let threadName = existing?.threadName;

      for (const line of lines) {
        try {
          const event: SessionEvent = JSON.parse(line);

          // Extract project dir from session.start
          if (event.type === "session.start" || event.type === "session.resume") {
            projectDir = event.data?.context?.cwd ?? projectDir;
          }

          // Extract thread name from session.title_changed
          if (event.type === "session.title_changed" && event.data) {
            threadName = (event.data as { title?: string }).title ?? threadName;
          }

          const eventStatus = determineStatus(event);
          if (eventStatus !== null) {
            status = eventStatus;
          }
        } catch {
          // Skip malformed lines
        }
      }

      if (status === null && !existing) return; // No meaningful status yet

      const newState: SessionState = {
        status: status ?? existing?.status ?? "idle",
        fileSize: fileInfo.size,
        threadName,
        projectDir,
        sessionId,
        lastGrowthAt: now,
      };

      const prev = existing?.status;
      this.states.set(sessionId, newState);

      // Only emit if status actually changed or this is first observation
      if (!existing || prev !== newState.status || existing.threadName !== threadName) {
        this.emitEvent(sessionId, newState, newState.status);
      }
    } catch {}
  }

  // --- Emit ---

  private emitEvent(sessionId: string, state: SessionState, status: AgentStatus): void {
    if (!this.ctx || !state.projectDir) return;

    const session = this.ctx.resolveSession(state.projectDir);
    if (!session) return;

    this.ctx.emit({
      agent: this.name,
      session,
      status,
      ts: Date.now(),
      threadId: sessionId,
      threadName: state.threadName,
    });
  }
}
