import assert from "node:assert/strict";
import { get } from "node:http";
import test, { type TestContext } from "node:test";
import { TokenVerifier } from "livekit-server-sdk";
import {
  CONTRACT_VERSION,
  type Approval,
  type RepositoryScope,
  type SteeringEvent,
  type Task,
  type WorkerSnapshot,
} from "../src/contracts.js";
import {
  startControlApi,
  type ApprovalFilter,
  type CreateTaskCommand,
  type CrewControl,
  type CrewControlEvent,
  type DecideApprovalCommand,
  type SteerTaskCommand,
} from "../src/control-api.js";
import type {
  VoiceAcknowledgment,
  VoiceLatencyReport,
  VoiceProviderConfiguration,
} from "../src/voice-contracts.js";
import { VoiceCoordinator } from "../src/voice-coordinator.js";
import { VoiceStore } from "../src/voice-store.js";
import { VoiceTokenService } from "../src/voice-token.js";

const repository: RepositoryScope = {
  id: "repo-1",
  root: "/workspace/repo",
  defaultBranch: "main",
  writablePaths: ["src/**"],
};

class FakeControl implements CrewControl {
  readonly tasks = new Map<string, Task>();
  readonly createCommands: CreateTaskCommand[] = [];
  readonly steeringCommands: SteerTaskCommand[] = [];
  readonly decisions: DecideApprovalCommand[] = [];
  readonly listeners = new Set<(event: CrewControlEvent) => void>();
  readonly workers: WorkerSnapshot[] = [];
  approvals: Approval[] = [approval("ap_1"), approval("ap_2")];
  private nextTask = 1;

  listRepositories(): readonly RepositoryScope[] {
    return [repository];
  }

  async createTask(command: CreateTaskCommand): Promise<Task> {
    this.createCommands.push(command);
    const id = `task_${this.nextTask++}`;
    const timestamp = new Date().toISOString();
    const task: Task = {
      schemaVersion: CONTRACT_VERSION,
      id,
      correlationId: command.correlationId ?? id,
      intakeKey: command.idempotencyKey,
      intakeHash: "hash",
      origin: command.origin,
      repository: command.repository,
      objective: command.objective,
      state: "READY",
      version: 1,
      workerIds: [],
      evidenceIds: [],
      steeringIds: [],
      approvalIds: [],
      blockers: [],
      limitations: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.tasks.set(id, task);
    return task;
  }

  addTask(taskId: string): void {
    const timestamp = new Date().toISOString();
    this.tasks.set(taskId, {
      schemaVersion: CONTRACT_VERSION,
      id: taskId,
      correlationId: taskId,
      intakeKey: taskId,
      intakeHash: "hash",
      origin: { interface: "command_center", actor: "operator" },
      repository,
      objective: "Existing work",
      state: "RUNNING",
      version: 1,
      workerIds: [],
      evidenceIds: [],
      steeringIds: [],
      approvalIds: [],
      blockers: [],
      limitations: [],
      createdAt: timestamp,
      updatedAt: timestamp,
    });
  }

  async listTasks(): Promise<readonly Task[]> {
    return [...this.tasks.values()];
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.tasks.get(taskId);
  }

  async listWorkers(): Promise<readonly WorkerSnapshot[]> {
    return this.workers;
  }

  async steerTask(command: SteerTaskCommand): Promise<SteeringEvent> {
    this.steeringCommands.push(command);
    return {
      schemaVersion: CONTRACT_VERSION,
      id: `steer_${this.steeringCommands.length}`,
      taskId: command.taskId,
      sequence: this.steeringCommands.length,
      clientKey: command.clientKey,
      intent: command.intent,
      instruction: command.instruction,
      actor: command.actor,
      status: "RECEIVED",
      receivedAt: new Date().toISOString(),
    };
  }

  async listApprovals(filter: ApprovalFilter): Promise<readonly Approval[]> {
    return this.approvals.filter((item) =>
      (!filter.taskId || item.taskId === filter.taskId)
      && (!filter.status || item.status === filter.status)
    );
  }

  async decideApproval(command: DecideApprovalCommand): Promise<Approval | undefined> {
    this.decisions.push(command);
    const existing = this.approvals.find((item) => item.id === command.approvalId);
    if (!existing) {
      return undefined;
    }
    const decided: Approval = {
      ...existing,
      status: command.decision,
      decidedBy: command.actor,
      decidedAt: new Date().toISOString(),
    };
    this.approvals = this.approvals.map((item) => item.id === decided.id ? decided : item);
    return decided;
  }

  subscribe(listener: (event: CrewControlEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

function approval(id: string): Approval {
  return {
    schemaVersion: CONTRACT_VERSION,
    id,
    taskId: "task_1",
    kind: "DEPLOYMENT",
    actionDigest: "abc123",
    context: { environment: "staging" },
    status: "PENDING",
    requestedBy: "worker",
    requestedAt: new Date().toISOString(),
  };
}

function taskBody(objective = "Implement command center") {
  return { objective, repository };
}

async function voiceApi(t: TestContext, provider?: VoiceProviderConfiguration): Promise<{
  api: Awaited<ReturnType<typeof startControlApi>>;
  control: FakeControl;
  store: VoiceStore;
}> {
  const control = new FakeControl();
  const store = new VoiceStore(":memory:");
  const tokens = new VoiceTokenService({
    apiKey: "test-key",
    apiSecret: "test-secret-that-is-long-enough-for-signing",
    allowedRoomPrefix: "kimi-crew-",
    agentName: "kimi-crew-voice",
    ttlSeconds: 120,
  });
  const coordinator = new VoiceCoordinator({
    control,
    store,
    defaultRepository: repository,
    network: "loopback",
  });
  const api = await startControlApi({
    control,
    token: "command-secret",
    voiceToken: "voice-secret",
    voice: {
      wsUrl: "wss://voice.test",
      tokens,
      coordinator,
      store,
      roomPrefix: "kimi-crew-",
      ...(provider ? { provider } : {}),
    },
  });
  t.after(async () => {
    await api.close();
    store.close();
  });
  return { api, control, store };
}

function postJson(
  url: string,
  token: string | undefined,
  body?: Record<string, unknown>,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

test("control API authenticates loopback requests and makes task intake idempotent", async (t) => {
  const control = new FakeControl();
  const api = await startControlApi({ control, token: "top-secret" });
  t.after(() => api.close());
  assert.match(api.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const unauthorized = await fetch(`${api.url}/v1/tasks?access_token=top-secret`);
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get("content-type") ?? "", /application\/problem\+json/);
  assert.equal(unauthorized.headers.get("access-control-allow-origin"), null);

  const missingKey = await fetch(`${api.url}/v1/tasks`, {
    method: "POST",
    headers: { Authorization: "Bearer top-secret", "Content-Type": "application/json" },
    body: JSON.stringify(taskBody()),
  });
  assert.equal(missingKey.status, 400);

  const [first, replay] = await Promise.all([
    fetch(`${api.url}/v1/tasks`, {
      method: "POST",
      headers: {
        Authorization: "Bearer top-secret",
        "Content-Type": "application/json",
        "Idempotency-Key": "request-1",
      },
      body: JSON.stringify(taskBody()),
    }),
    fetch(`${api.url}/v1/tasks`, {
      method: "POST",
      headers: {
        Authorization: "Bearer top-secret",
        "Content-Type": "application/json",
        "Idempotency-Key": "request-1",
      },
      body: JSON.stringify(taskBody()),
    }),
  ]);
  assert.equal(first.status, 201);
  assert.equal(replay.status, 201);
  assert.equal(control.createCommands.length, 1);
  const created = await first.json() as { task: Task };
  assert.equal(created.task.objective, "Implement command center");
  assert.equal(control.createCommands[0]?.origin.interface, "command_center");

  const conflict = await fetch(`${api.url}/v1/tasks`, {
    method: "POST",
    headers: {
      Authorization: "Bearer top-secret",
      "Content-Type": "application/json",
      "Idempotency-Key": "request-1",
    },
    body: JSON.stringify(taskBody("Different objective")),
  });
  assert.equal(conflict.status, 409);

  const listed = await fetch(`${api.url}/v1/tasks`, {
    headers: { Authorization: "Bearer top-secret" },
  });
  assert.deepEqual((await listed.json() as { tasks: Task[] }).tasks.map((task) => task.id), [created.task.id]);
  const repositories = await fetch(`${api.url}/v1/repositories`, {
    headers: { Authorization: "Bearer top-secret" },
  });
  assert.equal(repositories.status, 200);
  assert.deepEqual(await repositories.json(), { repositories: [repository] });
  const fetched = await fetch(`${api.url}/v1/tasks/${created.task.id}`, {
    headers: { Authorization: "Bearer top-secret" },
  });
  assert.equal(fetched.status, 200);
});

test("conversation answers read-only questions without creating or steering tasks", async (t) => {
  const control = new FakeControl();
  control.addTask("task_1");
  control.addTask("task_2");
  const api = await startControlApi({ control, token: "secret" });
  t.after(() => api.close());

  const response = await postJson(api.url + "/v1/conversation", "secret", { message: "d we have any tasks" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    handled: true,
    query: "tasks",
    text: "You have 2 tasks: 2 active.",
  });
  assert.equal(control.createCommands.length, 0);
  assert.equal(control.steeringCommands.length, 0);

  const status = await postJson(api.url + "/v1/conversation", "secret", { message: "What is the status?", taskId: "task_1" });
  assert.deepEqual(await status.json(), { handled: true, query: "task_status", text: "This task is running." });
  const actionable = await postJson(api.url + "/v1/conversation", "secret", { message: "Implement command center" });
  assert.deepEqual(await actionable.json(), { handled: false });
  assert.equal(control.createCommands.length, 0);
  assert.equal(control.steeringCommands.length, 0);
});

test("control API exposes authenticated worker snapshots for the Agents view", async (t) => {
  const control = new FakeControl();
  const at = "2026-01-01T00:00:00.000Z";
  control.workers.push({
    assignment: {
      schemaVersion: CONTRACT_VERSION,
      id: "implementation-1",
      taskId: "task_1",
      attempt: 1,
      role: "implementation",
      objective: "Implement visible worker activity",
      inputContext: [],
      excludedContext: [],
      writableScope: ["src/**"],
      requiredSkills: [],
      allowedTools: ["process"],
      approvalPolicy: "No commits",
      budget: { maxWorkers: 1, maxRuntimeMs: 1000, maxRetries: 0 },
      timeoutMs: 1000,
      branch: "crew/task_1/attempt-1",
      status: "RUNNING",
    },
    registeredAt: at,
    updatedAt: at,
    activities: [{
      schemaVersion: CONTRACT_VERSION,
      id: "activity-1",
      taskId: "task_1",
      assignmentId: "implementation-1",
      attempt: 1,
      role: "implementation",
      kind: "TOOL",
      summary: "Read running",
      at,
    }],
  });
  const api = await startControlApi({ control, token: "secret" });
  t.after(() => api.close());

  const unauthorized = await fetch(api.url + "/v1/workers");
  assert.equal(unauthorized.status, 401);
  const response = await fetch(api.url + "/v1/workers", { headers: { Authorization: "Bearer secret" } });
  assert.equal(response.status, 200);
  const body = await response.json() as { workers: WorkerSnapshot[] };
  assert.equal(body.workers[0]?.assignment.id, "implementation-1");
  assert.equal(body.workers[0]?.activities[0]?.summary, "Read running");
});

test("voice can steer but cannot read tasks or authorize approvals", async (t) => {
  const control = new FakeControl();
  const api = await startControlApi({
    control,
    token: "command-secret",
    voiceToken: "voice-secret",
  });
  t.after(() => api.close());

  const steered = await fetch(`${api.url}/v1/tasks/task_1/steering`, {
    method: "POST",
    headers: { Authorization: "Bearer voice-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ intent: "steer", instruction: "Focus on verification" }),
  });
  assert.equal(steered.status, 202);
  assert.equal(control.steeringCommands[0]?.origin, "voice");
  assert.equal(control.steeringCommands[0]?.intent, "steer");

  const denied = await fetch(`${api.url}/v1/approvals/ap_1/decision`, {
    method: "POST",
    headers: { Authorization: "Bearer voice-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "APPROVED" }),
  });
  assert.equal(denied.status, 403);
  assert.equal(control.decisions.length, 0);

  const voiceTask = await fetch(`${api.url}/v1/tasks/task_1`, {
    headers: { Authorization: "Bearer voice-secret" },
  });
  assert.equal(voiceTask.status, 403);
  const voiceRepositories = await fetch(`${api.url}/v1/repositories`, {
    headers: { Authorization: "Bearer voice-secret" },
  });
  assert.equal(voiceRepositories.status, 403);

  const pending = await fetch(`${api.url}/v1/approvals?taskId=task_1&status=PENDING`, {
    headers: { Authorization: "Bearer command-secret" },
  });
  assert.equal((await pending.json() as { approvals: Approval[] }).approvals.length, 2);
  const approved = await fetch(`${api.url}/v1/approvals/ap_1/decision`, {
    method: "POST",
    headers: { Authorization: "Bearer command-secret", "Content-Type": "application/json" },
    body: JSON.stringify({ decision: "approve", note: "Reviewed digest" }),
  });
  assert.equal(approved.status, 200);
  assert.equal(control.decisions[0]?.decision, "APPROVED");
  assert.equal(control.decisions[0]?.origin, "command_center");
  assert.equal(control.decisions[0]?.note, "Reviewed digest");
});

test("control API validates JSON and enforces its byte limit", async (t) => {
  const api = await startControlApi({
    control: new FakeControl(),
    token: "secret",
    maxJsonBytes: 64,
  });
  t.after(() => api.close());

  const malformed = await fetch(`${api.url}/v1/tasks/task_1/steering`, {
    method: "POST",
    headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.match(malformed.headers.get("content-type") ?? "", /application\/problem\+json/);

  const tooLarge = await fetch(`${api.url}/v1/tasks/task_1/steering`, {
    method: "POST",
    headers: { Authorization: "Bearer secret", "Content-Type": "application/json" },
    body: JSON.stringify({ intent: "steer", instruction: "x".repeat(100) }),
  });
  assert.equal(tooLarge.status, 413);

  const wrongType = await fetch(`${api.url}/v1/tasks/task_1/steering`, {
    method: "POST",
    headers: { Authorization: "Bearer secret", "Content-Type": "text/plain" },
    body: "status",
  });
  assert.equal(wrongType.status, 415);
});

test("control API streams authenticated events over SSE", async (t) => {
  const control = new FakeControl();
  const api = await startControlApi({ control, token: "secret", heartbeatMs: 60_000 });
  t.after(() => api.close());

  const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    get(`${api.url}/v1/events`, { headers: { Authorization: "Bearer secret" } }, resolve).once("error", reject);
  });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers["content-type"] ?? "", /text\/event-stream/);
  response.setEncoding("utf8");
  let received = "";
  const eventReceived = new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Timed out waiting for SSE event")), 2_000);
    response.on("data", (chunk: string) => {
      received += chunk;
      if (received.includes("event: ready") && !control.listeners.size) {
        reject(new Error("SSE listener was not registered"));
      }
      if (received.includes("event: ready") && control.listeners.size) {
        control.listeners.forEach((listener) => listener({
          id: "event-1",
          type: "task.updated",
          taskId: "task_1",
          data: { state: "RUNNING" },
        }));
      }
      if (received.includes("event: task.updated")) {
        clearTimeout(timeout);
        resolve();
      }
    });
    response.once("error", reject);
  });
  await eventReceived;
  assert.match(received, /id: event-1/);
  assert.match(received, /"state":"RUNNING"/);
  response.destroy();
});


test("command center static routes are public while v1 APIs require bearer auth", async (t) => {
  const api = await startControlApi({ control: new FakeControl(), token: "secret" });
  t.after(() => api.close());

  for (const path of ["/", "/assets/command-center.css", "/assets/command-center.js", "/vendor/livekit-client.js"]) {
    const response = await fetch(api.url + path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  }
  const missingAsset = await fetch(`${api.url}/assets/missing.js`);
  assert.equal(missingAsset.status, 404);
  const protectedApi = await fetch(`${api.url}/v1/tasks`);
  assert.equal(protectedApi.status, 401);
});

test("voice sessions mint dispatched room tokens with correct new-task and existing-task metadata", async (t) => {
  const { api, control } = await voiceApi(t);
  control.addTask("task_existing");
  const verifier = new TokenVerifier("test-key", "test-secret-that-is-long-enough-for-signing");

  const newIntakeResponse = await postJson(`${api.url}/v1/voice/session`, "command-secret", {});
  assert.equal(newIntakeResponse.status, 200);
  const newIntake = await newIntakeResponse.json() as {
    wsUrl: string;
    token: string;
    roomName: string;
    identity: string;
    turnDetection: VoiceProviderConfiguration["turnDetection"];
    sttProvider: string;
    sttModel: string;
    ttsProvider?: string;
    ttsModel?: string;
    taskId?: string;
  };
  assert.equal(newIntake.wsUrl, "wss://voice.test");
  assert.match(newIntake.roomName, /^kimi-crew-/);
  assert.match(newIntake.identity, /^voice-/);
  assert.equal(newIntake.turnDetection, "vad");
  assert.equal(newIntake.sttProvider, "openai");
  assert.equal(newIntake.sttModel, "gpt-4o-mini-transcribe");
  assert.equal(newIntake.ttsProvider, undefined);
  assert.equal(newIntake.ttsModel, undefined);
  assert.equal(newIntake.taskId, undefined);
  const newClaims = await verifier.verify(newIntake.token);
  assert.deepEqual(JSON.parse(newClaims.metadata!), {
    userIdentity: newIntake.identity,
    actor: "command-center",
  });
  assert.equal(newClaims.roomConfig?.agents[0]?.agentName, "kimi-crew-voice");
  assert.deepEqual(JSON.parse(newClaims.roomConfig!.agents[0]!.metadata), {
    userIdentity: newIntake.identity,
    actor: "command-center",
  });

  const existingResponse = await postJson(`${api.url}/v1/voice/session`, "command-secret", { taskId: "task_existing" });
  assert.equal(existingResponse.status, 200);
  const existing = await existingResponse.json() as typeof newIntake;
  assert.equal(existing.taskId, "task_existing");
  assert.notEqual(existing.roomName, newIntake.roomName);
  assert.notEqual(existing.identity, newIntake.identity);
  const existingClaims = await verifier.verify(existing.token);
  assert.deepEqual(JSON.parse(existingClaims.metadata!), {
    taskId: "task_existing",
    userIdentity: existing.identity,
    actor: "command-center",
  });

  const missingTask = await postJson(`${api.url}/v1/voice/session`, "command-secret", { taskId: "missing" });
  assert.equal(missingTask.status, 404);
  const voiceCredential = await postJson(`${api.url}/v1/voice/session`, "voice-secret", {});
  assert.equal(voiceCredential.status, 403);
  const unauthenticated = await postJson(`${api.url}/v1/voice/session`, undefined, {});
  assert.equal(unauthenticated.status, 401);
});

test("voice session discloses configured manual turn detection and speech models", async (t) => {
  const { api } = await voiceApi(t, {
    livekitUrl: "wss://voice.test",
    sttProvider: "custom-stt",
    sttModel: "manual-transcriber",
    ttsProvider: "custom-tts",
    ttsModel: "local-speaker",
    turnDetection: "manual",
  });

  const response = await postJson(`${api.url}/v1/voice/session`, "command-secret", {});
  assert.equal(response.status, 200);
  const session = await response.json() as {
    turnDetection: string;
    sttProvider: string;
    sttModel: string;
    ttsProvider: string;
    ttsModel: string;
  };
  assert.equal(session.turnDetection, "manual");
  assert.equal(session.sttProvider, "custom-stt");
  assert.equal(session.sttModel, "manual-transcriber");
  assert.equal(session.ttsProvider, "custom-tts");
  assert.equal(session.ttsModel, "local-speaker");
});

test("scripted voice API creates tasks and submits active correction, status, and cancellation", async (t) => {
  const { api, control, store } = await voiceApi(t);
  control.addTask("task_active");
  const timestamps = {
    endpointAt: "2026-01-01T00:00:00.100Z",
    speechStartedAt: "2026-01-01T00:00:00.000Z",
    transcriptionStartedAt: "2026-01-01T00:00:00.050Z",
  };

  const createdResponse = await postJson(`${api.url}/v1/voice/transcripts`, "command-secret", {
    utteranceId: "api-new-task",
    transcript: "Build a scripted voice task",
    ...timestamps,
  });
  assert.equal(createdResponse.status, 202);
  const created = await createdResponse.json() as VoiceAcknowledgment;
  assert.equal(created.intent, "task");
  assert.equal(created.transcript, "Build a scripted voice task");
  assert.equal(created.taskId, "task_1");
  assert.deepEqual(created.trace.provider, {
    livekitUrl: "wss://voice.test",
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    turnDetection: "vad",
  });
  assert.equal(control.createCommands.length, 1);
  assert.equal(control.createCommands[0]?.origin.interface, "voice");
  const eventTypes = store.listEvents("api-new-task").map((event) => event.type);
  assert.ok(eventTypes.indexOf("TRANSCRIPT_FINAL") < eventTypes.indexOf("STEERING_SUBMITTED"));
  assert.ok(eventTypes.indexOf("STEERING_SUBMITTED") < eventTypes.indexOf("STEERING_ACCEPTED"));
  assert.ok(eventTypes.indexOf("STEERING_ACCEPTED") < eventTypes.indexOf("RESPONSE_READY"));

  const requests = [
    { utteranceId: "api-correction", transcript: "Focus on the failing test", intent: "steer" },
    { utteranceId: "api-status", transcript: "What is the status?", intent: "status" },
    { utteranceId: "api-cancel", transcript: "Stop the active work", intent: "cancel" },
  ];
  for (const request of requests) {
    const response = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", {
      ...request,
      taskId: "task_active",
      ...timestamps,
    });
    assert.equal(response.status, 202, request.utteranceId);
    const acknowledgment = await response.json() as VoiceAcknowledgment;
    assert.equal(acknowledgment.intent, request.intent);
    assert.equal(acknowledgment.taskId, "task_active");
  }
  assert.deepEqual(control.steeringCommands.map((command) => command.intent), ["steer", "status", "cancel"]);
  assert.ok(control.steeringCommands.every((command) => command.origin === "voice"));
  const deniedRead = await fetch(`${api.url}/v1/tasks/task_active`, {
    headers: { Authorization: "Bearer voice-secret" },
  });
  assert.equal(deniedRead.status, 403);
});

test("disabled voice provider returns explicit 503 while text control remains functional", async (t) => {
  const control = new FakeControl();
  const api = await startControlApi({ control, token: "command-secret", voiceToken: "voice-secret" });
  t.after(() => api.close());

  const session = await postJson(`${api.url}/v1/voice/session`, "command-secret", {});
  assert.equal(session.status, 503);
  assert.equal((await session.json() as { code: string }).code, "VOICE_UNAVAILABLE");
  const transcript = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", { transcript: "Build text fallback" });
  assert.equal(transcript.status, 503);
  assert.equal((await transcript.json() as { code: string }).code, "VOICE_UNAVAILABLE");
  const latency = await fetch(`${api.url}/v1/voice/latency`, {
    headers: { Authorization: "Bearer command-secret" },
  });
  assert.equal(latency.status, 503);
  assert.equal((await latency.json() as { code: string }).code, "VOICE_UNAVAILABLE");

  const text = await postJson(`${api.url}/v1/tasks/task_1/steering`, "voice-secret", {
    intent: "status",
  });
  assert.equal(text.status, 202);
  const tasks = await fetch(`${api.url}/v1/tasks`, { headers: { Authorization: "Bearer command-secret" } });
  assert.equal(tasks.status, 200);
});

test("duplicate API utterances return the original acknowledgment without duplicate effects", async (t) => {
  const { api, control, store } = await voiceApi(t);
  const body = {
    utteranceId: "api-duplicate",
    transcript: "Create exactly one task",
  };
  const [firstResponse, concurrentResponse] = await Promise.all([
    postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", body),
    postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", body),
  ]);
  assert.equal(firstResponse.status, 202);
  assert.equal(concurrentResponse.status, 202);
  const first = await firstResponse.json() as VoiceAcknowledgment;
  const concurrent = await concurrentResponse.json() as VoiceAcknowledgment;
  assert.deepEqual(concurrent, first);
  assert.equal(control.createCommands.length, 1);

  const replayResponse = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", body);
  assert.equal(replayResponse.status, 202);
  assert.deepEqual(await replayResponse.json() as VoiceAcknowledgment, first);
  assert.equal(control.createCommands.length, 1);
  assert.equal(store.listEvents("api-duplicate").filter((event) => event.type === "TRANSCRIPT_FINAL").length, 1);
});


test("voice transcripts require a stable nonempty utterance ID without side effects", async (t) => {
  const { api, control, store } = await voiceApi(t);

  for (const body of [
    { transcript: "This request must not create a task" },
    { utteranceId: "   ", transcript: "This request must not create a task" },
  ]) {
    const response = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", body);
    assert.equal(response.status, 400);
    assert.match((await response.json() as { detail: string }).detail, /utteranceId/);
  }
  assert.equal(control.createCommands.length, 0);
  assert.equal(control.steeringCommands.length, 0);
  assert.equal(store.listEvents().length, 0);
});

test("voice latency reports use the configured provider and network filter", async (t) => {
  const { api } = await voiceApi(t);
  const transcript = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", {
    utteranceId: "latency-sample",
    transcript: "Build a latency sample",
    endpointAt: "2026-01-01T00:00:00.100Z",
    speechStartedAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(transcript.status, 202);

  for (const path of ["/v1/voice/latency", "/v1/voice/latency?network=loopback"]) {
    const response = await fetch(api.url + path, {
      headers: { Authorization: "Bearer command-secret" },
    });
    assert.equal(response.status, 200);
    const report = await response.json() as VoiceLatencyReport;
    assert.equal(report.sampleSize, 1);
    assert.equal(report.network, path.includes("network=") ? "loopback" : undefined);
    assert.deepEqual(report.provider, {
      livekitUrl: "wss://voice.test",
      sttProvider: "openai",
      sttModel: "gpt-4o-mini-transcribe",
      turnDetection: "vad",
    });
    assert.equal(report.percentiles.endpointingMs?.p50, 100);
  }

  const otherNetwork = await fetch(`${api.url}/v1/voice/latency?network=other`, {
    headers: { Authorization: "Bearer command-secret" },
  });
  assert.equal((await otherNetwork.json() as VoiceLatencyReport).sampleSize, 0);
  const voiceCredential = await fetch(`${api.url}/v1/voice/latency`, {
    headers: { Authorization: "Bearer voice-secret" },
  });
  assert.equal(voiceCredential.status, 403);
  const unauthenticated = await fetch(`${api.url}/v1/voice/latency`);
  assert.equal(unauthenticated.status, 401);
});

test("voice credentials cannot escalate through transcripts or approval decisions", async (t) => {
  const { api, control } = await voiceApi(t);
  control.addTask("task_active");

  const transcript = await postJson(`${api.url}/v1/voice/transcripts`, "voice-secret", {
    utteranceId: "sensitive-voice-request",
    transcript: "Approve the pending deployment",
    taskId: "task_active",
    endpointAt: "2026-01-01T00:00:00.000Z",
  });
  assert.equal(transcript.status, 202);
  const acknowledgment = await transcript.json() as VoiceAcknowledgment;
  assert.match(acknowledgment.text, /typed approval required/i);
  assert.match(acknowledgment.text, /no action was taken/i);
  assert.equal(control.steeringCommands.length, 0);
  assert.equal(control.decisions.length, 0);

  const decision = await postJson(`${api.url}/v1/approvals/ap_1/decision`, "voice-secret", {
    decision: "APPROVED",
  });
  assert.equal(decision.status, 403);
  assert.equal(control.decisions.length, 0);
});
