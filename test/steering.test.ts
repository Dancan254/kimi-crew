import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { CONTRACT_VERSION, type SteeringEvent, type Task, type WorkerResult } from "../src/contracts.js";
import { Coordinator, type SteerInput } from "../src/coordinator.js";
import type { MutationAudit } from "../src/store.js";
import { ActiveWorkerSessionRegistry, SteeringService } from "../src/steering.js";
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
  steerCalls = 0;
  promptCalls = 0;
  cancelCalls = 0;
  onSteer: ((options?: WorkerOperationOptions) => Promise<WorkerSteeringResult>) | undefined;
  onPrompt: ((options?: WorkerOperationOptions) => Promise<WorkerTurnResult>) | undefined;
  onCancel: (() => Promise<void>) | undefined;
  private readonly listeners = new Set<WorkerSessionListener>();

  async steer(_content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerSteeringResult> {
    this.steerCalls += 1;
    return this.onSteer?.(options) ?? { operationId: options?.operationId ?? "", status: "INJECTED", outcome: "injected" };
  }

  async prompt(_content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerTurnResult> {
    this.promptCalls += 1;
    return this.onPrompt?.(options) ?? { operationId: options?.operationId ?? "", status: "COMPLETED" };
  }

  async cancel(): Promise<void> {
    this.cancelCalls += 1;
    await this.onCancel?.();
  }

  async close(): Promise<void> {}

  subscribe(listener: WorkerSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: WorkerSessionEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}

class MemoryStore {
  private readonly events: SteeringEvent[] = [];

  constructor(private readonly task: Task) {}

  getSteeringEvent(taskId: string, clientKey: string): SteeringEvent | undefined {
    const event = this.events.find((candidate) => candidate.taskId === taskId && candidate.clientKey === clientKey);
    return event ? structuredClone(event) : undefined;
  }

  listSteeringEvents(taskId: string): SteeringEvent[] {
    return this.events.filter((event) => event.taskId === taskId).map((event) => structuredClone(event));
  }

  append(event: SteeringEvent): void {
    this.events.push(structuredClone(event));
  }

  updateSteeringEvent(event: SteeringEvent, _audit: MutationAudit): SteeringEvent {
    const index = this.events.findIndex((candidate) => candidate.id === event.id);
    assert.ok(index >= 0);
    this.events[index] = structuredClone(event);
    return structuredClone(event);
  }

  getTask(taskId: string): Task | undefined {
    return this.task.id === taskId ? structuredClone(this.task) : undefined;
  }
}

class MemoryCoordinator {
  readonly store: MemoryStore;

  constructor(readonly task: Task) {
    this.store = new MemoryStore(task);
  }

  getTask(taskId: string): Task | undefined {
    return this.store.getTask(taskId);
  }

  steer(input: SteerInput): SteeringEvent {
    const existing = this.store.getSteeringEvent(input.taskId, input.clientKey);
    if (existing) return existing;
    const at = new Date().toISOString();
    const observed = input.intent === "status" || input.intent === "cancel";
    if (input.intent === "cancel") this.task.state = "CANCELLED";
    const event: SteeringEvent = {
      schemaVersion: CONTRACT_VERSION,
      id: `ste-${this.task.steeringIds.length + 1}`,
      taskId: this.task.id,
      sequence: this.task.steeringIds.length + 1,
      clientKey: input.clientKey,
      intent: input.intent,
      instruction: input.instruction ?? "",
      actor: input.actor,
      status: observed ? "OBSERVED" : "RECEIVED",
      receivedAt: at,
      ...(observed ? { acceptedAt: at, observedAt: at } : {}),
      ...(input.intent === "status" ? { detail: `Task status recorded as ${this.task.state}` } : {}),
    };
    this.task.steeringIds.push(event.id);
    this.store.append(event);
    return event;
  }
}

function task(): Task {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "task-1",
    correlationId: "correlation-1",
    intakeKey: "intake-1",
    intakeHash: "hash-1",
    origin: { interface: "cli", actor: "test" },
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src/**"] },
    objective: "Implement steering",
    state: "RUNNING",
    version: 1,
    workerIds: [],
    evidenceIds: [],
    steeringIds: [],
    approvalIds: [],
    blockers: [],
    limitations: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

function setup(): {
  service: SteeringService;
  session: FakeSession;
  registry: ActiveWorkerSessionRegistry;
} {
  const registry = new ActiveWorkerSessionRegistry();
  const session = new FakeSession();
  registry.register(task().id, session);
  const coordinator = new MemoryCoordinator(task());
  return {
    service: new SteeringService(coordinator as unknown as Coordinator, registry),
    session,
    registry,
  };
}

function input(intent: SteerInput["intent"], clientKey: string = intent): SteerInput {
  return {
    taskId: "task-1",
    clientKey,
    intent,
    instruction: intent === "status" ? "Status" : intent === "cancel" ? "Cancel" : "Focus on verification",
    actor: "operator",
  };
}

test("native steer persists submitted and accepted timestamps with the event operation ID", async () => {
  const { service, session } = setup();
  let nativeOperationId = "";
  session.onSteer = async (options) => {
    nativeOperationId = options?.operationId ?? "";
    return { operationId: nativeOperationId, status: "INJECTED", outcome: "injected" };
  };

  const event = await service.steer(input("steer"));

  assert.equal(nativeOperationId, event.id);
  assert.equal(event.status, "ACCEPTED");
  assert.ok(event.receivedAt);
  assert.ok(event.submittedAt);
  assert.ok(event.acceptedAt);
  assert.equal(event.observedAt, undefined);
  assert.deepEqual(service.timeline(event.taskId), [event]);
});

test("clientKey replay validates request fields and exact replays have no native side effects", async () => {
  const { service, session } = setup();
  const request: SteerInput = {
    taskId: "task-1",
    clientKey: "replay-key",
    intent: "steer",
    actor: "operator",
  };
  const first = await service.steer(request);
  assert.equal(session.steerCalls, 1);

  assert.deepEqual(await service.steer(request), first);
  assert.equal(session.steerCalls, 1);
  assert.deepEqual(await service.steer({ ...request, instruction: "" }), first);
  assert.equal(session.steerCalls, 1);

  for (const mismatch of [
    { ...request, intent: "queue" as const },
    { ...request, instruction: "different instruction" },
    { ...request, actor: "different-actor" },
  ]) {
    await assert.rejects(service.steer(mismatch), { code: "CONFLICT" });
  }
  assert.equal(session.steerCalls, 1);
  assert.equal(session.promptCalls, 0);
});

test("a native update supports accepted then observed without model-generated status", async () => {
  const { service, session } = setup();
  session.onSteer = async (options) => {
    session.emit({
      type: "update",
      sessionId: session.sessionId,
      operationId: options?.operationId ?? "",
      at: new Date().toISOString(),
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "understood" } },
    });
    return { operationId: options?.operationId ?? "", status: "INJECTED", outcome: "injected" };
  };

  const event = await service.steer(input("steer"));

  assert.equal(event.status, "OBSERVED");
  assert.ok(event.submittedAt);
  assert.ok(event.acceptedAt);
  assert.ok(event.observedAt);
});

test("same-session redirection is reported distinctly and becomes observed on a native update", async () => {
  const { service, session } = setup();
  session.onSteer = async (options) => {
    session.emit({
      type: "update",
      sessionId: session.sessionId,
      operationId: options?.operationId ?? "",
      at: new Date().toISOString(),
      update: { sessionUpdate: "crew_steering_observed" },
    });
    return {
      operationId: options?.operationId ?? "",
      status: "PROMPTED",
      outcome: "promptRequired",
      reason: "promptRequired",
    };
  };

  const event = await service.steer(input("steer"));
  assert.equal(event.status, "OBSERVED");
  assert.equal(session.cancelCalls, 0);
  assert.match(event.detail ?? "", /redirect|correction|same|Native session update/i);
  assert.ok(event.observedAt);
});

test("accepted same-session redirection remains subscribed for a later observed effect", async () => {
  const { service, session } = setup();
  session.onSteer = async (options) => ({
    operationId: options?.operationId ?? "",
    status: "PROMPTED",
    outcome: "promptRequired",
    reason: "promptRequired",
  });
  const accepted = await service.steer(input("steer", "later-observation"));
  assert.equal(accepted.status, "ACCEPTED");
  assert.equal(accepted.observedAt, undefined);

  session.emit({
    type: "update",
    sessionId: session.sessionId,
    operationId: accepted.id,
    at: new Date().toISOString(),
    update: { sessionUpdate: "crew_steering_observed" },
  });
  await new Promise((resolve) => setImmediate(resolve));
  const observed = service.timeline(accepted.taskId)[0]!;
  assert.equal(observed.status, "OBSERVED");
  assert.ok(observed.observedAt);
});

test("mid-tool native deferral is durable and is not marked observed", async () => {
  const { service, session } = setup();
  session.onSteer = async (options) => {
    session.emit({
      type: "operation",
      sessionId: session.sessionId,
      operationId: options?.operationId ?? "",
      kind: "steer",
      status: "DEFERRED",
      detail: "mid_tool",
      at: new Date().toISOString(),
    });
    return { operationId: options?.operationId ?? "", status: "DEFERRED", reason: "mid_tool" };
  };

  const event = await service.steer(input("steer"));

  assert.equal(event.status, "DEFERRED");
  assert.equal(event.detail, "mid_tool");
  assert.equal(event.observedAt, undefined);
  assert.equal(session.steerCalls, 1);
});

test("native steering failure persists FAILED with a visible detail", async () => {
  const { service, session } = setup();
  session.onSteer = async () => {
    throw new Error("native transport unavailable");
  };

  const event = await service.steer(input("steer"));

  assert.equal(event.status, "FAILED");
  assert.ok(event.submittedAt);
  assert.match(event.detail ?? "", /native transport unavailable/);
});

test("queue uses WorkerSession.prompt and records native completion", async () => {
  const { service, session } = setup();
  let operationId = "";
  session.onPrompt = async (options) => {
    operationId = options?.operationId ?? "";
    return { operationId, status: "COMPLETED" };
  };

  const event = await service.steer(input("queue"));

  assert.equal(session.promptCalls, 1);
  assert.equal(session.steerCalls, 0);
  assert.equal(operationId, event.id);
  assert.equal(event.status, "OBSERVED");
  assert.ok(event.submittedAt);
  assert.ok(event.acceptedAt);
  assert.ok(event.observedAt);
});

test("no session defers steer and queue while status never calls the model", async () => {
  const registry = new ActiveWorkerSessionRegistry();
  const coordinator = new MemoryCoordinator(task());
  const service = new SteeringService(coordinator as unknown as Coordinator, registry);

  const steered = await service.steer(input("steer"));
  const queued = await service.steer(input("queue"));
  const status = await service.steer(input("status"));

  assert.equal(steered.status, "DEFERRED");
  assert.equal(queued.status, "DEFERRED");
  assert.equal(status.status, "OBSERVED");
  assert.match(status.detail ?? "", /RUNNING/);
});

function realCoordinator(t: TestContext): { coordinator: Coordinator; task: Task } {
  const coordinator = new Coordinator(":memory:");
  t.after(() => coordinator.close());
  const created = coordinator.createTask({
    intakeKey: "intake-1",
    origin: { interface: "cli", actor: "test" },
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src/**"] },
    objective: "Cancel safely",
  });
  return { coordinator, task: created };
}

test("active cancel calls native cancel before local terminal state and late results stay terminal", async (t) => {
  const { coordinator, task } = realCoordinator(t);
  const session = new FakeSession();
  const registry = new ActiveWorkerSessionRegistry();
  registry.register(task.id, session);
  const service = new SteeringService(coordinator, registry);
  let stateDuringNativeCancel = "";
  session.onCancel = async () => {
    stateDuringNativeCancel = coordinator.getTask(task.id)?.state ?? "missing";
  };

  const event = await service.steer({
    taskId: task.id,
    clientKey: "cancel-1",
    intent: "cancel",
    actor: "operator",
    instruction: "Stop",
  });

  assert.equal(session.cancelCalls, 1);
  assert.equal(stateDuringNativeCancel, "INTAKE");
  assert.equal(event.status, "OBSERVED");
  assert.equal(coordinator.getTask(task.id)?.state, "CANCELLED");
  const workerResult: WorkerResult = {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: "assignment-late",
    taskId: task.id,
    attempt: 1,
    outcome: "COMPLETED",
    claims: ["late completion"],
    observations: [],
    changedFiles: [],
    verification: [],
    blockers: [],
    limitations: [],
    summary: "late native completion",
  };
  const afterLateResult = coordinator.recordWorkerResult({
    result: workerResult,
    expectedVersion: event.status === "OBSERVED" ? coordinator.getTask(task.id)!.version : task.version,
    actor: "worker",
  });
  assert.equal(afterLateResult.state, "CANCELLED");
  assert.equal(coordinator.store.getWorkerResult("assignment-late", 1), undefined);
});

test("native cancel failure is visible and leaves the task non-terminal", async (t) => {
  const { coordinator, task } = realCoordinator(t);
  const session = new FakeSession();
  session.onCancel = async () => {
    throw new Error("cancel transport failed");
  };
  const registry = new ActiveWorkerSessionRegistry();
  registry.register(task.id, session);
  const service = new SteeringService(coordinator, registry);

  await assert.rejects(service.steer({
    taskId: task.id,
    clientKey: "cancel-failure",
    intent: "cancel",
    actor: "operator",
    instruction: "Stop",
  }), { code: "STEERING_CANCEL_FAILED" });
  assert.equal(coordinator.getTask(task.id)?.state, "INTAKE");
});

test("without an active session cancel may cancel the local task", async (t) => {
  const { coordinator, task } = realCoordinator(t);
  const service = new SteeringService(coordinator, new ActiveWorkerSessionRegistry());
  const event = await service.steer({
    taskId: task.id,
    clientKey: "local-cancel",
    intent: "cancel",
    actor: "operator",
    instruction: "Stop",
  });
  assert.equal(event.status, "OBSERVED");
  assert.equal(coordinator.getTask(task.id)?.state, "CANCELLED");
});
