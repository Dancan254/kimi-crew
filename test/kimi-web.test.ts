import assert from "node:assert/strict";
import test from "node:test";
import {
  KimiWebClient,
  type KimiWebSocket,
  type KimiWebSocketFactory,
} from "../src/adapters/kimi-web.js";
import { CrewError } from "../src/errors.js";
import type { WorkerSessionEvent } from "../src/worker-session.js";

const text = [{ type: "text" as const, text: "implement the change" }];

interface FetchCall {
  url: string;
  init: RequestInit;
  resolve: (response: Response) => void;
  reject: (error: Error) => void;
}

class FakeFetch {
  readonly calls: FetchCall[] = [];
  readonly fetch: typeof fetch = (input, init) => new Promise<Response>((resolve, reject) => {
    this.calls.push({ url: String(input), init: init ?? {}, resolve, reject });
  });

  respond(index: number, body: unknown, status = 200): void {
    const call = this.calls[index];
    assert.ok(call, `missing fetch call ${index}`);
    call.resolve(new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }));
  }

  body(index: number): unknown {
    const call = this.calls[index];
    assert.ok(call);
    return call.init.body ? JSON.parse(String(call.init.body)) : undefined;
  }
}

class FakeSocket implements KimiWebSocket {
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  onclose: (() => void) | null = null;
  readonly sent: Record<string, unknown>[] = [];

  constructor(readonly url: string, readonly protocols: readonly string[]) {}

  send(data: string): void {
    const frame = JSON.parse(data) as Record<string, unknown>;
    this.sent.push(frame);
    if (frame.type === "subscribe") {
      queueMicrotask(() => this.receive({ type: "response", request_id: frame.request_id, code: 0 }));
    }
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  receive(frame: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

function setup(): {
  fakeFetch: FakeFetch;
  client: KimiWebClient;
  sockets: FakeSocket[];
} {
  const fakeFetch = new FakeFetch();
  const sockets: FakeSocket[] = [];
  const webSocketFactory: KimiWebSocketFactory = (url, protocols) => {
    const socket = new FakeSocket(url, protocols);
    sockets.push(socket);
    queueMicrotask(() => socket.open());
    return socket;
  };
  let id = 0;
  const client = new KimiWebClient({
    baseUrl: "http://kimi.local/",
    token: "test-token",
    fetch: fakeFetch.fetch,
    webSocketFactory,
    idFactory: () => `generated-${++id}`,
  });
  return { fakeFetch, client, sockets };
}

function ok(data: unknown): Record<string, unknown> {
  return { code: 0, msg: "success", data, request_id: "request-1" };
}

function accepted(promptId: string, status: "running" | "queued" | "blocked" | "failed", messageId = `message-${promptId}`): Record<string, unknown> {
  return ok({
    prompt_id: promptId,
    user_message_id: messageId,
    status,
    content: text,
    created_at: "2026-01-01T00:00:00.000Z",
  });
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

async function waitFor(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (condition()) return;
    await flush();
  }
  assert.ok(condition(), "condition was not met");
}

async function assertPending(promise: Promise<unknown>): Promise<void> {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  await flush();
  assert.equal(settled, false);
}

function userMessage(sessionId: string, turnId: string, promptId: string, placement: "opener" | "steer" = "opener"): Record<string, unknown> {
  return {
    type: "item.ended",
    session_id: sessionId,
    turn_id: turnId,
    item: {
      item_id: `message-${promptId}`,
      type: "user_message",
      prompt_ids: [promptId],
      placement,
      status: "ended",
    },
  };
}

function turnEnded(sessionId: string, turnId: string, outcome: "completed" | "interrupted" | "failed", endReason?: string): Record<string, unknown> {
  return {
    type: "turn.ended",
    session_id: sessionId,
    turn: {
      turn_id: turnId,
      status: "ended",
      outcome,
      ...(endReason ? { end_reason: endReason } : {}),
    },
  };
}

test("prompt uses raw prompt_id/content, authenticated subscription, and settles only on its matching turn.ended", async () => {
  const { fakeFetch, client, sockets } = setup();
  const session = client.session("session/with slash");
  const events: WorkerSessionEvent[] = [];
  session.subscribe((event) => events.push(event));
  const prompting = session.prompt(text, { operationId: "prompt-stable" });
  await waitFor(() => fakeFetch.calls.length === 1);

  assert.equal(fakeFetch.calls[0]?.url, "http://kimi.local/api/v1/sessions/session%2Fwith%20slash/prompts");
  assert.deepEqual(fakeFetch.body(0), { prompt_id: "prompt-stable", content: text });
  assert.equal(new Headers(fakeFetch.calls[0]?.init.headers).get("authorization"), "Bearer test-token");
  assert.equal(sockets[0]?.url, "ws://kimi.local/api/v1/ws");
  assert.deepEqual(sockets[0]?.protocols, ["kimi-code.bearer.test-token"]);
  assert.deepEqual(sockets[0]?.sent[0], {
    type: "subscribe",
    request_id: "subscribe-1",
    session_id: "session/with slash",
  });

  fakeFetch.respond(0, accepted("prompt-stable", "running"));
  await flush();
  await assertPending(prompting);
  const socket = sockets[0]!;
  socket.receive(turnEnded("session/with slash", "unrelated-turn", "completed"));
  await assertPending(prompting);

  socket.receive({
    type: "turn.started",
    session_id: "session/with slash",
    turn: { turn_id: "turn-1", status: "running" },
  });
  socket.receive({
    type: "item.started",
    session_id: "session/with slash",
    turn_id: "turn-1",
    item: { item_id: "assistant-1", type: "assistant_message", status: "running" },
  });
  socket.receive({
    type: "item.delta",
    session_id: "session/with slash",
    turn_id: "turn-1",
    item_id: "assistant-1",
    field: "text",
    delta: "streamed reply",
  });
  socket.receive(userMessage("session/with slash", "turn-1", "prompt-stable"));
  socket.receive(turnEnded("session/with slash", "turn-1", "completed"));

  assert.deepEqual(await prompting, {
    operationId: "prompt-stable",
    status: "COMPLETED",
    stopReason: "completed",
  });
  const update = events.find((event) => event.type === "update");
  assert.equal(update?.type === "update" && update.operationId, "prompt-stable");
  assert.equal(update?.type === "update" && update.update.content && !Array.isArray(update.update.content)
    ? (update.update.content as { text: string }).text
    : undefined, "streamed reply");
  await client.close();
});

test("running and queued acceptances remain pending until each correlated turn ends", async () => {
  const { fakeFetch, client, sockets } = setup();
  const session = client.session("session-1");
  const first = session.prompt(text, { operationId: "first" });
  const second = session.prompt(text, { operationId: "second" });
  await waitFor(() => fakeFetch.calls.length === 2);
  fakeFetch.respond(0, accepted("first", "running"));
  fakeFetch.respond(1, accepted("second", "queued"));
  await flush();
  await assertPending(first);
  await assertPending(second);

  const socket = sockets[0]!;
  socket.receive(userMessage("session-1", "turn-1", "first"));
  socket.receive(turnEnded("session-1", "turn-1", "completed"));
  assert.equal((await first).status, "COMPLETED");
  await assertPending(second);

  socket.receive(userMessage("session-1", "turn-2", "second"));
  socket.receive(turnEnded("session-1", "turn-2", "completed"));
  assert.equal((await second).status, "COMPLETED");
  await client.close();
});

test("direct steer is INJECTED only for running acceptance and exposes queued acceptance as DEFERRED", async () => {
  const { fakeFetch, client } = setup();
  const session = client.session("session-1");
  const running = session.steer(text, { operationId: "steer-running" });
  const queued = session.steer(text, { operationId: "steer-queued" });
  await waitFor(() => fakeFetch.calls.length === 2);
  assert.equal(fakeFetch.calls[0]?.url, "http://kimi.local/api/v1/sessions/session-1/steer");
  assert.deepEqual(fakeFetch.body(0), { prompt_id: "steer-running", content: text });
  fakeFetch.respond(0, accepted("steer-running", "running"));
  fakeFetch.respond(1, accepted("steer-queued", "queued"));

  assert.deepEqual(await running, {
    operationId: "steer-running",
    promptId: "steer-running",
    status: "INJECTED",
    outcome: "injected",
    acceptanceStatus: "running",
  });
  assert.deepEqual(await queued, {
    operationId: "steer-queued",
    promptId: "steer-queued",
    status: "DEFERRED",
    outcome: "promptRequired",
    reason: "promptRequired",
    acceptanceStatus: "queued",
  });
  assert.equal(fakeFetch.calls.length, 2);
  await client.close();
});

test("abort uses the prompt action endpoint and cancellation settles on interrupted turn.ended", async () => {
  const { fakeFetch, client, sockets } = setup();
  const session = client.session("session-1");
  const prompting = session.prompt(text, { operationId: "prompt-to-abort" });
  await waitFor(() => fakeFetch.calls.length === 1);
  fakeFetch.respond(0, accepted("prompt-to-abort", "running"));
  await flush();

  const cancelling = session.cancel({ operationId: "abort-operation" });
  await waitFor(() => fakeFetch.calls.length === 2);
  assert.equal(
    fakeFetch.calls[1]?.url,
    "http://kimi.local/api/v1/sessions/session-1/prompts/prompt-to-abort:abort",
  );
  assert.equal(fakeFetch.body(1), undefined);
  fakeFetch.respond(1, ok({ aborted: true }));
  await cancelling;
  await assertPending(prompting);

  const socket = sockets[0]!;
  socket.receive(userMessage("session-1", "turn-1", "prompt-to-abort"));
  socket.receive(turnEnded("session-1", "turn-1", "interrupted", "user_cancelled"));
  assert.deepEqual(await prompting, {
    operationId: "prompt-to-abort",
    status: "CANCELLED",
    stopReason: "user_cancelled",
  });
  await client.close();
});

test("failed and blocked acceptance settle FAILED without waiting for a turn", async () => {
  const { fakeFetch, client } = setup();
  const failed = client.prompt("session-1", text, { operationId: "failed" });
  const blocked = client.prompt("session-1", text, { operationId: "blocked" });
  await waitFor(() => fakeFetch.calls.length === 2);
  fakeFetch.respond(0, accepted("failed", "failed"));
  fakeFetch.respond(1, accepted("blocked", "blocked"));
  assert.deepEqual(await failed, { operationId: "failed", status: "FAILED", stopReason: "failed" });
  assert.deepEqual(await blocked, { operationId: "blocked", status: "FAILED", stopReason: "blocked" });
  await client.close();
});

test("stable prompt IDs replay the same promise and changed content conflicts locally", async () => {
  const { fakeFetch, client } = setup();
  const session = client.session("session-1");
  const first = session.prompt(text, { operationId: "stable" });
  const replay = session.prompt(text, { operationId: "stable" });
  assert.equal(first, replay);
  assert.throws(
    () => session.prompt([{ type: "text", text: "changed" }], { operationId: "stable" }),
    { code: "KIMI_WEB_PROMPT_ID_CONFLICT" },
  );
  await waitFor(() => fakeFetch.calls.length === 1);
  fakeFetch.respond(0, accepted("stable", "blocked"));
  await first;
  await client.close();
});

test("createSession posts metadata.cwd and returns data.id", async () => {
  const { fakeFetch, client } = setup();
  const creating = client.createSession("/repo");
  await waitFor(() => fakeFetch.calls.length === 1);
  assert.equal(fakeFetch.calls[0]?.url, "http://kimi.local/api/v1/sessions");
  assert.deepEqual(fakeFetch.body(0), { metadata: { cwd: "/repo" } });
  fakeFetch.respond(0, ok({ id: "session-created" }));
  assert.equal((await creating).sessionId, "session-created");
  await client.close();
});

test("malformed acceptance, server idempotency conflict, and nonzero business codes reject", async (context) => {
  await context.test("obsolete camelCase acceptance is rejected", async () => {
    const { fakeFetch, client } = setup();
    const prompting = client.prompt("session-1", text, { operationId: "expected" });
    await waitFor(() => fakeFetch.calls.length === 1);
    fakeFetch.respond(0, ok({ promptId: "expected", status: "completed" }));
    await assert.rejects(prompting, (error: unknown) => {
      assert.ok(error instanceof CrewError);
      assert.equal(error.code, "KIMI_WEB_MALFORMED_RESPONSE");
      return true;
    });
    await client.close();
  });

  await context.test("changed-body idempotency conflict is surfaced", async () => {
    const { fakeFetch, client } = setup();
    const prompting = client.prompt("session-1", text, { operationId: "stable" });
    await waitFor(() => fakeFetch.calls.length === 1);
    fakeFetch.respond(0, { code: 40927, msg: "prompt_id conflict", data: null, request_id: "request-1" });
    await assert.rejects(prompting, { code: "KIMI_WEB_PROMPT_ID_CONFLICT" });
    await client.close();
  });

  await context.test("missing response envelope fields are rejected", async () => {
    const { fakeFetch, client } = setup();
    const prompting = client.prompt("session-1", text);
    await waitFor(() => fakeFetch.calls.length === 1);
    fakeFetch.respond(0, { data: accepted("generated-1", "running") });
    await assert.rejects(prompting, { code: "KIMI_WEB_MALFORMED_RESPONSE" });
    await client.close();
  });
});
