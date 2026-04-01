import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, writeFileSync, rmSync, appendFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { CopilotCliAgentWatcher, determineStatus } from "../src/agents/watchers/copilot-cli";
import type { AgentEvent } from "../src/contracts/agent";
import type { AgentWatcherContext } from "../src/contracts/agent-watcher";

// --- determineStatus ---

describe("Copilot CLI determineStatus", () => {
  // Session lifecycle
  test("returns running for session.start", () => {
    expect(determineStatus({ type: "session.start" })).toBe("running");
  });

  test("returns running for session.resume", () => {
    expect(determineStatus({ type: "session.resume" })).toBe("running");
  });

  test("returns idle for session.idle", () => {
    expect(determineStatus({ type: "session.idle" })).toBe("idle");
  });

  test("returns done for session.shutdown", () => {
    expect(determineStatus({ type: "session.shutdown" })).toBe("done");
  });

  test("returns done for session.task_complete", () => {
    expect(determineStatus({ type: "session.task_complete" })).toBe("done");
  });

  test("returns error for session.error", () => {
    expect(determineStatus({ type: "session.error" })).toBe("error");
  });

  // User messages
  test("returns running for user.message", () => {
    expect(determineStatus({ type: "user.message" })).toBe("running");
  });

  // Assistant activity
  test("returns running for assistant.turn_start", () => {
    expect(determineStatus({ type: "assistant.turn_start" })).toBe("running");
  });

  test("returns running for assistant.message with tool requests", () => {
    expect(determineStatus({
      type: "assistant.message",
      data: { toolRequests: [{ name: "shell", type: "function" }] },
    })).toBe("running");
  });

  test("returns running for assistant.message without tool requests", () => {
    expect(determineStatus({
      type: "assistant.message",
      data: { toolRequests: [] },
    })).toBe("running");
  });

  test("returns done for assistant.turn_end", () => {
    expect(determineStatus({ type: "assistant.turn_end" })).toBe("done");
  });

  // Tool execution
  test("returns running for tool.execution_start", () => {
    expect(determineStatus({ type: "tool.execution_start" })).toBe("running");
  });

  test("returns running for tool.execution_complete", () => {
    expect(determineStatus({ type: "tool.execution_complete" })).toBe("running");
  });

  test("returns running for tool.user_requested", () => {
    expect(determineStatus({ type: "tool.user_requested" })).toBe("running");
  });

  // Subagent
  test("returns running for subagent.started", () => {
    expect(determineStatus({ type: "subagent.started" })).toBe("running");
  });

  test("returns running for subagent.completed", () => {
    expect(determineStatus({ type: "subagent.completed" })).toBe("running");
  });

  test("returns error for subagent.failed", () => {
    expect(determineStatus({ type: "subagent.failed" })).toBe("error");
  });

  // Abort
  test("returns interrupted for abort", () => {
    expect(determineStatus({ type: "abort" })).toBe("interrupted");
  });

  // Control events that should not change status
  test("returns null for session.model_change", () => {
    expect(determineStatus({ type: "session.model_change" })).toBeNull();
  });

  test("returns null for session.title_changed", () => {
    expect(determineStatus({ type: "session.title_changed" })).toBeNull();
  });

  test("returns null for assistant.reasoning", () => {
    expect(determineStatus({ type: "assistant.reasoning" })).toBeNull();
  });

  test("returns null for assistant.streaming_delta", () => {
    expect(determineStatus({ type: "assistant.streaming_delta" })).toBeNull();
  });

  test("returns null for assistant.message_delta", () => {
    expect(determineStatus({ type: "assistant.message_delta" })).toBeNull();
  });

  test("returns null for assistant.usage", () => {
    expect(determineStatus({ type: "assistant.usage" })).toBeNull();
  });

  test("returns null for tool.execution_partial_result", () => {
    expect(determineStatus({ type: "tool.execution_partial_result" })).toBeNull();
  });

  test("returns null for tool.execution_progress", () => {
    expect(determineStatus({ type: "tool.execution_progress" })).toBeNull();
  });

  test("returns null for pending_messages.modified", () => {
    expect(determineStatus({ type: "pending_messages.modified" })).toBeNull();
  });

  test("returns null for skill.invoked", () => {
    expect(determineStatus({ type: "skill.invoked" })).toBeNull();
  });

  test("returns null for session.info", () => {
    expect(determineStatus({ type: "session.info" })).toBeNull();
  });

  test("returns null for session.warning", () => {
    expect(determineStatus({ type: "session.warning" })).toBeNull();
  });

  test("returns null for session.context_changed", () => {
    expect(determineStatus({ type: "session.context_changed" })).toBeNull();
  });

  test("returns null for unknown event type", () => {
    expect(determineStatus({ type: "some.unknown.event" })).toBeNull();
  });

  test("returns null for empty object", () => {
    expect(determineStatus({})).toBeNull();
  });

  // Session lifecycle: full turn sequence
  test("full turn: start → user → assistant → turn_end", () => {
    expect(determineStatus({ type: "session.start" })).toBe("running");
    expect(determineStatus({ type: "user.message" })).toBe("running");
    expect(determineStatus({ type: "assistant.turn_start" })).toBe("running");
    expect(determineStatus({ type: "assistant.message", data: { toolRequests: [] } })).toBe("running");
    expect(determineStatus({ type: "assistant.turn_end" })).toBe("done");
    expect(determineStatus({ type: "session.idle" })).toBe("idle");
  });

  // Tool use turn sequence
  test("tool turn: user → assistant with tools → tool exec → turn_end", () => {
    expect(determineStatus({ type: "user.message" })).toBe("running");
    expect(determineStatus({ type: "assistant.turn_start" })).toBe("running");
    expect(determineStatus({
      type: "assistant.message",
      data: { toolRequests: [{ name: "read_file", type: "function" }] },
    })).toBe("running");
    expect(determineStatus({ type: "tool.execution_start" })).toBe("running");
    expect(determineStatus({ type: "tool.execution_complete" })).toBe("running");
    expect(determineStatus({ type: "assistant.turn_end" })).toBe("done");
  });

  // Abort during turn
  test("abort during running turn", () => {
    expect(determineStatus({ type: "user.message" })).toBe("running");
    expect(determineStatus({ type: "assistant.turn_start" })).toBe("running");
    expect(determineStatus({ type: "abort" })).toBe("interrupted");
  });
});

// --- CopilotCliAgentWatcher integration tests ---

describe("CopilotCliAgentWatcher", () => {
  let tempDir: string;
  let watcher: CopilotCliAgentWatcher;
  let emittedEvents: AgentEvent[];
  let ctx: AgentWatcherContext;

  beforeEach(() => {
    tempDir = join(tmpdir(), `copilot-cli-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(tempDir, { recursive: true });

    emittedEvents = [];
    ctx = {
      resolveSession: (dir: string) => dir.includes("myproject") ? "myproject" : null,
      emit: (event: AgentEvent) => emittedEvents.push({ ...event }),
    };

    // Override COPILOT_HOME so the watcher looks at our temp dir
    process.env.COPILOT_HOME = tempDir;
    mkdirSync(join(tempDir, "session-state"), { recursive: true });
  });

  afterEach(() => {
    watcher?.stop();
    delete process.env.COPILOT_HOME;
    try { rmSync(tempDir, { recursive: true }); } catch {}
  });

  test("seed scan emits current sessions", async () => {
    const sessionId = "test-session-001";
    const sessionDir = join(tempDir, "session-state", sessionId);
    mkdirSync(sessionDir, { recursive: true });

    // Write a session.start event
    const events = [
      JSON.stringify({
        type: "session.start",
        data: {
          sessionId,
          context: { cwd: "/home/user/myproject" },
          copilotVersion: "0.0.420",
        },
        id: "evt-1",
        timestamp: new Date().toISOString(),
        parentId: null,
      }),
      JSON.stringify({
        type: "user.message",
        data: { content: "Hello" },
        id: "evt-2",
        timestamp: new Date().toISOString(),
        parentId: "evt-1",
      }),
    ].join("\n") + "\n";

    writeFileSync(join(sessionDir, "events.jsonl"), events);

    watcher = new CopilotCliAgentWatcher();
    watcher.start(ctx);

    // Wait for seed scan + poll
    await new Promise((r) => setTimeout(r, 3000));

    expect(emittedEvents.length).toBeGreaterThanOrEqual(1);
    const event = emittedEvents[0];
    expect(event.agent).toBe("copilot-cli");
    expect(event.session).toBe("myproject");
    expect(event.status).toBe("running");
    expect(event.threadId).toBe(sessionId);
  }, 10000);

  test("emits status change when events.jsonl grows", async () => {
    const sessionId = "test-session-002";
    const sessionDir = join(tempDir, "session-state", sessionId);
    mkdirSync(sessionDir, { recursive: true });

    // Initial: session.start
    writeFileSync(join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "session.start",
        data: { sessionId, context: { cwd: "/home/user/myproject" } },
        id: "evt-1",
        timestamp: new Date().toISOString(),
        parentId: null,
      }) + "\n",
    );

    watcher = new CopilotCliAgentWatcher();
    watcher.start(ctx);
    await new Promise((r) => setTimeout(r, 3000));

    // Append turn_end → should emit "done"
    appendFileSync(join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "assistant.turn_end",
        data: {},
        id: "evt-3",
        timestamp: new Date().toISOString(),
        parentId: "evt-2",
      }) + "\n",
    );

    await new Promise((r) => setTimeout(r, 3000));

    const doneEvents = emittedEvents.filter((e) => e.status === "done");
    expect(doneEvents.length).toBeGreaterThanOrEqual(1);
  }, 10000);

  test("does not emit when session resolves to unknown", async () => {
    const sessionId = "test-session-003";
    const sessionDir = join(tempDir, "session-state", sessionId);
    mkdirSync(sessionDir, { recursive: true });

    // cwd doesn't match resolveSession → should not emit
    writeFileSync(join(sessionDir, "events.jsonl"),
      JSON.stringify({
        type: "session.start",
        data: { sessionId, context: { cwd: "/unknown/path" } },
        id: "evt-1",
        timestamp: new Date().toISOString(),
        parentId: null,
      }) + "\n",
    );

    watcher = new CopilotCliAgentWatcher();
    watcher.start(ctx);
    await new Promise((r) => setTimeout(r, 3000));

    expect(emittedEvents.length).toBe(0);
  }, 10000);

  test("detects abort as interrupted", async () => {
    const sessionId = "test-session-004";
    const sessionDir = join(tempDir, "session-state", sessionId);
    mkdirSync(sessionDir, { recursive: true });

    const events = [
      JSON.stringify({
        type: "session.start",
        data: { sessionId, context: { cwd: "/home/user/myproject" } },
        id: "evt-1",
        timestamp: new Date().toISOString(),
        parentId: null,
      }),
      JSON.stringify({
        type: "abort",
        data: {},
        id: "evt-2",
        timestamp: new Date().toISOString(),
        parentId: "evt-1",
      }),
    ].join("\n") + "\n";

    writeFileSync(join(sessionDir, "events.jsonl"), events);

    watcher = new CopilotCliAgentWatcher();
    watcher.start(ctx);
    await new Promise((r) => setTimeout(r, 3000));

    const interruptedEvents = emittedEvents.filter((e) => e.status === "interrupted");
    expect(interruptedEvents.length).toBeGreaterThanOrEqual(1);
  }, 10000);
});
