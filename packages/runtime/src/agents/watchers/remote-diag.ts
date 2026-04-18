/**
 * Remote Diagnostics agent watcher for opensessions.
 *
 * Watches the remote-diag run state files at:
 *   ~/code/unified-dashboard/scripts/remote-diag/runs/*.json
 *
 * Each run file contains the full orchestration state including
 * manager and worker agents with their tmux sessions and build status.
 *
 * This watcher bridges the remote-diag orchestrator into the opensessions
 * TUI so all diagnostic agent sessions are visible alongside regular
 * Claude Code / Copilot CLI sessions.
 *
 * Status mapping:
 *   - pending/launching → "waiting"
 *   - running → "running"
 *   - waiting (for pipeline) → "waiting"
 *   - done → "done"
 *   - failed → "error"
 *   - interrupted → "interrupted"
 */

import { watch, type FSWatcher } from "fs";
import { readdir, readFile, stat } from "fs/promises";
import { join } from "path";
import { homedir } from "os";
import type { AgentStatus } from "../../contracts/agent";
import type { AgentWatcher, AgentWatcherContext } from "../../contracts/agent-watcher";

const POLL_MS = 5000;
const STALE_MS = 10 * 60 * 1000;

interface RunState {
  run_id: string;
  phase: string;
  spec: { name: string; description?: string };
  manager?: AgentData;
  workers: AgentData[];
  updated_at: number;
}

interface AgentData {
  agent_id: string;
  role: string;
  state: string;
  branch: string;
  strategy: string;
  tmux_session: string;
  iterations: number;
  updated_at: number;
  builds?: BuildData[];
}

interface BuildData {
  build_id: number;
  state: string;
  result?: string;
  stages_passed?: number;
  stages_total?: number;
}

function mapState(state: string): AgentStatus {
  switch (state) {
    case "pending":
    case "launching":
      return "waiting";
    case "running":
      return "running";
    case "waiting":
      return "waiting";
    case "done":
      return "done";
    case "failed":
      return "error";
    case "interrupted":
      return "interrupted";
    default:
      return "idle";
  }
}

function buildThreadName(agent: AgentData, spec: { name: string }): string {
  const role = agent.role === "manager" ? "MGR" : "WKR";
  const build = agent.builds?.length
    ? ` #${agent.builds[agent.builds.length - 1].build_id}`
    : "";
  const iter = agent.iterations > 0 ? ` i${agent.iterations}` : "";
  return `[${role}] ${spec.name}/${agent.strategy || agent.branch.split("/").pop()}${build}${iter}`;
}

export class RemoteDiagAgentWatcher implements AgentWatcher {
  readonly name = "remote-diag";
  private runsDir: string;
  private timer: ReturnType<typeof setInterval> | null = null;
  private watcher: FSWatcher | null = null;
  private knownFiles = new Map<string, number>(); // filename → mtime

  constructor() {
    this.runsDir = join(
      homedir(),
      "code",
      "unified-dashboard",
      "scripts",
      "remote-diag",
      "runs",
    );
  }

  start(ctx: AgentWatcherContext): void {
    // Initial scan
    this.scan(ctx);

    // Watch for changes
    try {
      this.watcher = watch(this.runsDir, (_event, filename) => {
        if (filename?.endsWith(".json")) {
          this.scan(ctx);
        }
      });
      this.watcher.on("error", () => {
        // Directory might not exist yet — that's fine
      });
    } catch {
      // Directory doesn't exist yet — rely on polling
    }

    // Poll periodically
    this.timer = setInterval(() => this.scan(ctx), POLL_MS);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  private async scan(ctx: AgentWatcherContext): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(this.runsDir);
    } catch {
      return; // Directory doesn't exist yet
    }

    const now = Date.now();

    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;

      const filepath = join(this.runsDir, entry);
      try {
        const st = await stat(filepath);
        const mtime = st.mtimeMs;

        // Skip if unchanged
        if (this.knownFiles.get(entry) === mtime) continue;
        this.knownFiles.set(entry, mtime);

        // Skip stale files
        if (now - mtime > STALE_MS) continue;

        const content = await readFile(filepath, "utf-8");
        const run: RunState = JSON.parse(content);

        this.emitAgentEvents(ctx, run, now);
      } catch {
        // Corrupt or in-progress write — skip
      }
    }
  }

  private emitAgentEvents(
    ctx: AgentWatcherContext,
    run: RunState,
    now: number,
  ): void {
    const agents: AgentData[] = [];
    if (run.manager) agents.push(run.manager);
    agents.push(...run.workers);

    for (const agent of agents) {
      // Resolve session — use the tmux session name to match
      const session = agent.tmux_session
        ? ctx.resolveSession(agent.tmux_session) || agent.tmux_session
        : `diag-${agent.agent_id}`;

      ctx.emit({
        agent: this.name,
        session,
        status: mapState(agent.state),
        ts: (agent.updated_at || 0) * 1000 || now,
        threadId: `${run.run_id}:${agent.agent_id}`,
        threadName: buildThreadName(agent, run.spec),
      });
    }
  }
}
