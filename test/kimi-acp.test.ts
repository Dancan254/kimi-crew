import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import test from "node:test";
import {
  KimiAcpAdapter,
  type JsonRpcMessage,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type KimiAcpProcess,
  type KimiAcpSession,
  type KimiAcpTransport,
  type KimiPermissionHandler,
} from "../src/adapters/kimi-acp.js";
import type { WorkerSessionEvent } from "../src/worker-session.js";

const text = [{ type: "text" as const, text: "implement the change" }];

class FakeTransport implements KimiAcpTransport {
  readonly sent: JsonRpcMessage[] = [];
  private readonly listeners = new Set<(message: JsonRpcMessage) => void>();

  send(message: JsonRpcMessage): void {
    this.sent.push(structuredClone(message));
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  requests(method?: string): JsonRpcRequest[] {
    return this.sent.filter((message): message is JsonRpcRequest =>
      "id" in message && "method" in message && (!method || message.method === method));
  }

  notifications(method?: string): JsonRpcNotification[] {
    return this.sent.filter((message): message is JsonRpcNotification =>
      !("id" in message) && "method" in message && (!method || message.method === method));
  }

  respond(request: JsonRpcRequest, result: unknown): void {
    this.receive({ jsonrpc: "2.0", id: request.id, result });
  }

  fail(request: JsonRpcRequest, code: number | string, message: string, data?: unknown): void {
    this.receive({
      jsonrpc: "2.0",
      id: request.id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  notify(method: string, params: unknown): void {
    this.receive({ jsonrpc: "2.0", method, params });
  }

  serverRequest(id: string, method: string, params: unknown): void {
    this.receive({ jsonrpc: "2.0", id, method, params });
  }

  private receive(message: JsonRpcMessage): void {
    for (const listener of this.listeners) listener(message);
  }
}

async function setup(steering = true, onPermission?: KimiPermissionHandler): Promise<{
  transport: FakeTransport;
  adapter: KimiAcpAdapter;
  session: KimiAcpSession;
}> {
  const transport = new FakeTransport();
  let nextId = 0;
  const adapter = new KimiAcpAdapter({
    transport,
    idFactory: (kind) => `${kind}-${++nextId}`,
    ...(onPermission ? { onPermission } : {}),
  });
  const initializing = adapter.initialize();
  transport.respond(transport.requests("initialize")[0]!, {
    protocolVersion: 1,
    _meta: { steering: { supported: steering } },
  });
  await initializing;
  const creating = adapter.newSession({ cwd: "/repo" });
  await flush();
  transport.respond(transport.requests("session/new")[0]!, { sessionId: "session-1" });
  const session = await creating;
  return { transport, adapter, session };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test("an unexpected clean ACP process exit rejects pending initialization", async () => {
  const emitter = new EventEmitter();
  const process = {
    stdin: { write: () => true, end: () => {} },
    stdout: { on: (event: "data", listener: (chunk: Buffer | string) => void) => emitter.on(event, listener) },
    on: emitter.on.bind(emitter),
  } as unknown as KimiAcpProcess;
  const adapter = new KimiAcpAdapter({ spawn: () => process });
  emitter.emit("close", 0);
  await assert.rejects(adapter.initialize(), /kimi acp exited with code 0/);
});

test("native steering is gated by initialize _meta.steering.supported", async () => {
  const { transport, session } = await setup(false);
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));

  const result = await session.steer(text, { operationId: "steer-unsupported" });

  assert.deepEqual(result, {
    operationId: "steer-unsupported",
    status: "DEFERRED",
    reason: "unsupported",
  });
  assert.equal(transport.requests("_session/steering").length, 0);
  assert.equal(events.some((event) =>
    event.type === "operation" && event.operationId === "steer-unsupported" && event.status === "DEFERRED"), true);
});

test("unsupported native steering redirects the active generation in the same session", async () => {
  const { transport, session } = await setup(false);
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const prompting = session.prompt(text, { operationId: "original-assignment" });
  const originalRequest = transport.requests("session/prompt")[0]!;

  const steeringPromise = session.steer([{ type: "text", text: "narrow the change" }], { operationId: "live-correction" });
  await flush();
  transport.respond(originalRequest, { stopReason: "cancelled" });
  const steering = await steeringPromise;
  assert.equal(steering.status, "PROMPTED");
  assert.equal(steering.outcome, "promptRequired");
  assert.equal(transport.notifications("session/cancel").length, 1);
  assert.equal(transport.requests("_session/steering").length, 0);
  const requests = transport.requests("session/prompt");
  assert.equal(requests.length, 2);
  const redirected = requests[1]!.params as { prompt: Array<{ type: string; text?: string }> };
  assert.equal(redirected.prompt[0]?.text, "implement the change");
  assert.match(redirected.prompt[1]?.text ?? "", /Live correction received/);
  assert.equal(redirected.prompt[2]?.text, "narrow the change");

  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "corrected" } },
  });
  assert.equal(events.some((event) => event.type === "update"
    && event.operationId === "live-correction"
    && event.update.sessionUpdate === "crew_steering_observed"), true);
  transport.respond(requests[1]!, { stopReason: "end_turn" });
  assert.deepEqual(await prompting, { operationId: "original-assignment", status: "COMPLETED", stopReason: "end_turn" });
  assert.equal(events.filter((event) => event.type === "operation" && event.operationId === "original-assignment" && event.status === "COMPLETED").length, 1);
});

test("rapid same-session corrections preserve order and supersede the older steering operation", async () => {
  const { transport, session } = await setup(false);
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const prompting = session.prompt(text, { operationId: "rapid-original" });
  const firstSteering = session.steer([{ type: "text", text: "first correction" }], { operationId: "correction-1" });
  await flush();
  transport.respond(transport.requests("session/prompt")[0]!, { stopReason: "cancelled" });
  await firstSteering;
  const secondSteering = session.steer([{ type: "text", text: "second correction" }], { operationId: "correction-2" });
  await flush();
  transport.respond(transport.requests("session/prompt")[1]!, { stopReason: "cancelled" });
  await secondSteering;
  const requests = transport.requests("session/prompt");
  assert.equal(requests.length, 3);
  assert.equal(transport.notifications("session/cancel").length, 2);
  const finalPrompt = (requests[2]!.params as { prompt: Array<{ text?: string }> }).prompt;
  assert.equal(finalPrompt[2]?.text, "first correction");
  assert.equal(finalPrompt[4]?.text, "second correction");
  assert.equal(events.some((event) => event.type === "operation" && event.operationId === "correction-1"
    && event.status === "DEFERRED" && event.detail === "superseded_by:correction-2"), true);

  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "latest" } },
  });
  assert.equal(events.some((event) => event.type === "update" && event.operationId === "correction-2"), true);
  assert.equal(events.some((event) => event.type === "update" && event.operationId === "correction-1"), false);
  transport.respond(requests[2]!, { stopReason: "end_turn" });
  assert.equal((await prompting).status, "COMPLETED");
});

test("prompt calls use an adapter-owned FIFO and streamed updates retain stable operation IDs", async () => {
  const { transport, session } = await setup();
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));

  const first = session.prompt(text, { operationId: "prompt-1" });
  const second = session.prompt(text, { operationId: "prompt-2" });
  assert.equal(transport.requests("session/prompt").length, 1);
  const firstRequest = transport.requests("session/prompt")[0]!;
  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working" } },
  });
  transport.respond(firstRequest, { stopReason: "end_turn" });
  assert.deepEqual(await first, { operationId: "prompt-1", status: "COMPLETED", stopReason: "end_turn" });
  assert.equal(transport.requests("session/prompt").length, 2);

  const secondRequest = transport.requests("session/prompt")[1]!;
  transport.respond(secondRequest, { stopReason: "end_turn" });
  assert.equal((await second).operationId, "prompt-2");
  const update = events.find((event) => event.type === "update");
  assert.equal(update?.type === "update" && update.operationId, "prompt-1");
  assert.equal(events.some((event) =>
    event.type === "operation" && event.operationId === "prompt-2" && event.status === "QUEUED"), true);
});

test("turn.agent_busy requeues the same turn and retries only after turn end", async () => {
  const { transport, session } = await setup();
  const prompting = session.prompt(text, { operationId: "busy-prompt" });
  const request = transport.requests("session/prompt")[0]!;
  transport.fail(request, -32000, "busy", { code: "turn.agent_busy" });
  await flush();
  assert.equal(transport.requests("session/prompt").length, 1);

  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "turn_end" },
  });
  assert.equal(transport.requests("session/prompt").length, 2);
  transport.respond(transport.requests("session/prompt")[1]!, { stopReason: "end_turn" });
  assert.equal((await prompting).operationId, "busy-prompt");
});

test("native steering reports injection and noRunningTurn sends exactly one ordinary prompt", async () => {
  const { transport, session } = await setup();
  const steering = session.steer(text, { operationId: "steer-success" });
  const request = transport.requests("_session/steering")[0]!;
  assert.deepEqual(request.params, { sessionId: session.sessionId, prompt: text });
  transport.respond(request, { outcome: "injected" });
  assert.deepEqual(await steering, {
    operationId: "steer-success",
    status: "INJECTED",
    outcome: "injected",
  });

  const fallback = session.steer(text, { operationId: "steer-idle-race" });
  const steeringRequest = transport.requests("_session/steering")[1]!;
  transport.respond(steeringRequest, { outcome: "noRunningTurn" });
  await flush();
  const prompts = transport.requests("session/prompt");
  assert.equal(prompts.length, 1);
  transport.respond(prompts[0]!, { stopReason: "end_turn" });
  const result = await fallback;
  assert.equal(result.status, "PROMPTED");
  assert.equal(result.operationId, "steer-idle-race");
  assert.equal(result.turn?.status, "COMPLETED");
  assert.equal(transport.requests("session/prompt").length, 1);
});

test("mid-tool steering is deferred until the current tool returns", async () => {
  const { transport, session } = await setup();
  const prompting = session.prompt(text, { operationId: "tool-prompt" });
  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "tool_call", toolCallId: "tool-1", status: "in_progress" },
  });
  const steering = session.steer(text, { operationId: "safe-steer" });
  assert.equal(transport.requests("_session/steering").length, 0);

  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: "completed" },
  });
  const request = transport.requests("_session/steering")[0]!;
  assert.ok(request);
  transport.respond(request, { outcome: "injected" });
  assert.equal((await steering).status, "INJECTED");

  await session.cancel({ operationId: "cancel-tool-prompt" });
  assert.equal((await prompting).status, "CANCELLED");
});

test("cancel is a notification, settles the original prompt, and accepts late events and responses", async () => {
  const { transport, session } = await setup();
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const prompting = session.prompt(text, { operationId: "cancel-me" });
  const request = transport.requests("session/prompt")[0]!;

  await session.cancel({ operationId: "cancel-operation" });
  assert.deepEqual(await prompting, { operationId: "cancel-me", status: "CANCELLED" });
  const cancellation = transport.notifications("session/cancel")[0]!;
  assert.deepEqual(cancellation, {
    jsonrpc: "2.0",
    method: "session/cancel",
    params: { sessionId: session.sessionId },
  });
  assert.equal(transport.requests("_session/steering").length, 0);

  transport.notify("session/update", {
    sessionId: session.sessionId,
    update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late" } },
  });
  transport.respond(request, { stopReason: "end_turn" });
  await flush();
  assert.equal(events.some((event) =>
    event.type === "update" && event.operationId === "cancel-me" && event.update.sessionUpdate === "agent_message_chunk"), true);
});

test("request_permission is answered through the injected callback", async () => {
  const { transport, session } = await setup(true, async (request) => {
    assert.equal(request.sessionId, session.sessionId);
    return { outcome: "selected", optionId: "allow-once" };
  });
  transport.serverRequest("permission-rpc-1", "session/request_permission", {
    sessionId: session.sessionId,
    options: [{ optionId: "allow-once" }],
  });
  await flush();
  const response = transport.sent.find((message) => "id" in message && message.id === "permission-rpc-1");
  assert.deepEqual(response, {
    jsonrpc: "2.0",
    id: "permission-rpc-1",
    result: { outcome: { outcome: "selected", optionId: "allow-once" } },
  });
});
