import assert from "node:assert/strict";
import test from "node:test";
import { CONTRACT_VERSION, type WorkerActivityUpdate, type WorkerAssignment, type WorkerResult } from "../src/contracts.js";
import {
  ActiveWorkerSessionRegistry,
} from "../src/steering.js";
import {
  buildKimiWorkerPrompt,
  KimiWorkerAdapter,
  parseKimiWorkerResult,
  workerActivityFromSessionEvent,
} from "../src/kimi-worker.js";
import type {
  WorkerContentBlock,
  WorkerOperationOptions,
  WorkerSession,
  WorkerSessionEvent,
  WorkerSessionListener,
  WorkerSteeringResult,
  WorkerTurnResult,
} from "../src/worker-session.js";

class FakeSession implements WorkerSession {
  readonly sessionId = "session-1";
  readonly promptCalls: Array<{ content: readonly WorkerContentBlock[]; options?: WorkerOperationOptions }> = [];
  closeCalls = 0;
  responseText = "";
  redirect = false;
  readonly responseTextQueue: string[] = [];
  private readonly listeners = new Set<WorkerSessionListener>();

  async prompt(content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerTurnResult> {
    this.promptCalls.push({ content, ...(options ? { options } : {}) });
    const responseText = this.responseTextQueue.shift() ?? this.responseText;
    if (this.redirect) {
      this.emitText("obsolete partial response");
      this.emit({
        type: "operation",
        sessionId: this.sessionId,
        operationId: "live-correction",
        kind: "steer",
        status: "PROMPTED",
        detail: "cancel_continue",
        at: new Date().toISOString(),
      });
      this.emitText(responseText);
      return { operationId: options?.operationId ?? "unexpected", status: "COMPLETED" };
    }
    const midpoint = Math.floor(responseText.length / 2);
    this.emitText(responseText.slice(0, midpoint));
    this.emit({ type: "update", sessionId: this.sessionId, at: new Date().toISOString(), update: {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "not part of the result" },
    } });
    this.emitText(responseText.slice(midpoint));
    return { operationId: options?.operationId ?? "unexpected", status: "COMPLETED" };
  }

  async steer(): Promise<WorkerSteeringResult> {
    throw new Error("not used by worker test");
  }

  async cancel(): Promise<void> {}

  async close(): Promise<void> {
    this.closeCalls += 1;
  }

  subscribe(listener: WorkerSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emitText(text: string): void {
    this.emit({
      type: "update",
      sessionId: this.sessionId,
      at: new Date().toISOString(),
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
    });
  }

  private emit(event: WorkerSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

function assignment(overrides: Partial<WorkerAssignment> = {}): WorkerAssignment {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "assignment-1",
    taskId: "task-1",
    attempt: 2,
    role: "implementation",
    objective: "Implement the approved behavior",
    inputContext: ["Specification: spec-1", "AC-1: behavior works"],
    excludedContext: ["secrets"],
    writableScope: ["src/**", "test/**"],
    requiredSkills: ["typescript"],
    allowedTools: ["process", "git"],
    approvalPolicy: "No automatic commit, push, or merge",
    budget: { maxWorkers: 1, maxRuntimeMs: 10_000, maxRetries: 0 },
    timeoutMs: 10_000,
    worktreePath: "/worktrees/task-1-attempt-2",
    branch: "crew/task-1/attempt-2",
    status: "RUNNING",
    ...overrides,
  };
}

function result(value: WorkerAssignment): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: value.id,
    taskId: value.taskId,
    attempt: value.attempt,
    outcome: "COMPLETED",
    claims: ["Changed the implementation"],
    observations: ["Worker observed its own command"],
    changedFiles: ["src/example.ts"],
    verification: [{
      argv: ["npm", "test"],
      cwd: value.worktreePath!,
      exitCode: 0,
      stdout: "claimed pass",
      stderr: "",
      startedAt: "2026-01-01T00:00:00.000Z",
      durationMs: 5,
      timedOut: false,
    }],
    blockers: [],
    limitations: [],
    summary: "Implementation complete",
  };
}

test("creates a session in the worktree, streams one strict WorkerResult, and closes", async () => {
  const session = new FakeSession();
  const value = assignment();
  session.responseText = JSON.stringify(result(value));
  const factory = {
    createCalls: [] as string[],
    async create(worktreePath: string) {
      this.createCalls.push(worktreePath);
      return session;
    },
    async resume(): Promise<WorkerSession> {
      throw new Error("create expected");
    },
  };
  const registry = new ActiveWorkerSessionRegistry();
  const adapter = new KimiWorkerAdapter({ factory, registry });
  const activities: WorkerActivityUpdate[] = [];

  const actual = await adapter.run(value, { onActivity: (update) => activities.push(update) });

  assert.deepEqual(actual, result(value));
  assert.deepEqual(factory.createCalls, [value.worktreePath]);
  assert.equal(session.promptCalls[0]?.options?.operationId, value.id);
  assert.equal(session.promptCalls[0]?.content.length, 1);
  const prompt = session.promptCalls[0]?.content[0];
  assert.equal(prompt?.type, "text");
  if (prompt?.type === "text") {
    assert.match(prompt.text, /Specification and input context/);
    assert.match(prompt.text, /src\/\*\*/);
    assert.match(prompt.text, /Do not commit, push, merge/);
    assert.match(prompt.text, /exactly one WorkerResult JSON object/);
    assert.match(prompt.text, /never independently observed verification/);
  }
  assert.equal(session.closeCalls, 1);
  assert.equal(registry.get(value.taskId), undefined);
  assert.deepEqual(activities.map((update) => update.summary), [
    "Started isolated Kimi Code session",
    "Kimi is preparing its result",
    "Kimi is reasoning",
  ]);
});

test("same-session redirection discards obsolete partial output and preserves the structured result", async () => {
  const session = new FakeSession();
  const value = assignment();
  session.responseText = JSON.stringify(result(value));
  session.redirect = true;
  const adapter = new KimiWorkerAdapter({
    factory: {
      create: async () => session,
      resume: async () => { throw new Error("create expected"); },
    },
  });
  const activities: WorkerActivityUpdate[] = [];

  const actual = await adapter.run(value, { onActivity: (update) => activities.push(update) });
  assert.deepEqual(actual, result(value));
  assert.ok(activities.some((update) => update.summary === "Generation restarted with your correction in the same session"));
});

test("recovers a malformed final response without repeating implementation", async () => {
  const session = new FakeSession();
  const value = assignment();
  session.responseTextQueue.push("The allocation behavior is complete", JSON.stringify(result(value)));
  const adapter = new KimiWorkerAdapter({
    factory: {
      create: async () => session,
      resume: async () => { throw new Error("create expected"); },
    },
  });
  const activities: WorkerActivityUpdate[] = [];

  const actual = await adapter.run(value, { onActivity: (update) => activities.push(update) });

  assert.deepEqual(actual, result(value));
  assert.equal(session.promptCalls.length, 2);
  assert.equal(session.promptCalls[0]?.options?.operationId, value.id);
  assert.equal(session.promptCalls[1]?.options?.operationId, `${value.id}:result-recovery`);
  const recovery = session.promptCalls[1]?.content[0];
  assert.equal(recovery?.type, "text");
  if (recovery?.type === "text") assert.match(recovery.text, /Do not edit files, call tools, rerun commands, or repeat implementation/);
  assert.ok(activities.some((update) => update.summary === "Retrying the structured result without repeating implementation"));
  assert.equal(session.closeCalls, 1);
});

test("resumes an existing session and makes reviewer prompts read-only", async () => {
  const session = new FakeSession();
  const value = assignment({ role: "review", sessionId: "existing-session" });
  session.responseText = JSON.stringify(result(value));
  const resumed: Array<{ sessionId: string; worktreePath: string }> = [];
  const adapter = new KimiWorkerAdapter({
    factory: {
      async create(): Promise<WorkerSession> {
        throw new Error("resume expected");
      },
      async resume(sessionId: string, worktreePath: string) {
        resumed.push({ sessionId, worktreePath });
        return session;
      },
    },
  });

  await adapter.run(value);

  assert.deepEqual(resumed, [{ sessionId: "existing-session", worktreePath: value.worktreePath! }]);
  const block = session.promptCalls[0]?.content[0];
  assert.equal(block?.type, "text");
  if (block?.type === "text") {
    assert.match(block.text, /Reviewer mode: read-only/);
    assert.match(block.text, /\(read-only; no writable paths\)/);
  }
  assert.equal(session.closeCalls, 1);
});

test("maps tool activity to concise metadata without raw command content", () => {
  const update = workerActivityFromSessionEvent({
    type: "update",
    sessionId: "session-1",
    at: "2026-01-01T00:00:00.000Z",
    update: {
      sessionUpdate: "tool_call",
      toolCallId: "tool-1",
      kind: "execute",
      status: "in_progress",
      title: "secret-command --token=do-not-store",
      rawInput: { command: "secret-command --token=do-not-store" },
    },
  });
  assert.equal(update?.kind, "TOOL");
  assert.equal(update?.summary, "Command running");
  assert.equal(update?.detail, undefined);
  assert.doesNotMatch(JSON.stringify(update), /secret-command|do-not-store|rawInput/);
  assert.equal(workerActivityFromSessionEvent({
    type: "update",
    sessionId: "session-1",
    at: "2026-01-01T00:00:00.000Z",
    update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
  })?.summary, "Tool completed");
});

test("bounds variable context without dropping required output instructions", () => {
  const prompt = buildKimiWorkerPrompt(assignment({
    objective: "x".repeat(20_000),
    inputContext: ["specification ".repeat(2_000)],
  }), 2_000);
  assert.equal(prompt.length, 2_000);
  assert.match(prompt, /exactly one WorkerResult JSON object/);
  assert.match(prompt, /\.\.\.\[context truncated\]/);
});

test("strict parsing rejects prose, identity mismatches, and unknown fields", async () => {
  const value = assignment();
  assert.throws(() => parseKimiWorkerResult(`\`\`\`json\n${JSON.stringify(result(value))}\n\`\`\``, value), {
    code: "INVALID_WORKER_RESULT",
  });
  assert.throws(() => parseKimiWorkerResult(JSON.stringify({ ...result(value), attempt: 3 }), value), {
    code: "INVALID_WORKER_RESULT",
  });
  assert.throws(() => parseKimiWorkerResult(JSON.stringify({ ...result(value), observedVerification: true }), value), {
    code: "INVALID_WORKER_RESULT",
  });
  assert.throws(() => parseKimiWorkerResult(`${JSON.stringify(result(value))}\n{}`, value), {
    code: "INVALID_WORKER_RESULT",
  });

  const session = new FakeSession();
  session.responseText = "not JSON";
  const adapter = new KimiWorkerAdapter({
    factory: {
      async create() { return session; },
      async resume() { return session; },
    },
  });
  await assert.rejects(adapter.run(value), { code: "INVALID_WORKER_RESULT" });
  assert.equal(session.closeCalls, 1);
});

test("requires an isolated worktree before creating a session", async () => {
  let created = 0;
  const adapter = new KimiWorkerAdapter({
    factory: {
      async create(): Promise<WorkerSession> {
        created += 1;
        throw new Error("unreachable");
      },
      async resume(): Promise<WorkerSession> {
        throw new Error("unreachable");
      },
    },
  });
  await assert.rejects(adapter.run(assignment({ worktreePath: "" })), { code: "WORKER_WORKTREE_REQUIRED" });
  assert.equal(created, 0);
});
