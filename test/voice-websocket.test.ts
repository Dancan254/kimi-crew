import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import WebSocket from "ws";

import type { RepositoryScope } from "../src/contracts.js";
import { startControlApi } from "../src/control-api.js";
import { CoordinatorControl } from "../src/coordinator-control.js";
import { Coordinator } from "../src/coordinator.js";
import type { VoiceProviderConfiguration } from "../src/voice-contracts.js";
import type {
  StreamingSynthesizedSpeech,
  SynthesizeSpeechInput,
  TranscribeSpeechInput,
  VoiceSpeechProvider,
} from "../src/voice-openai.js";
import { VoiceStore } from "../src/voice-store.js";
import {
  VOICE_WEBSOCKET_PATH,
  VoiceWebSocketTicketService,
  WebSocketVoiceService,
} from "../src/voice-websocket.js";

const repository: RepositoryScope = {
  id: "repo-ws",
  root: "/workspace/repo-ws",
  defaultBranch: "main",
  writablePaths: ["**"],
};

type SocketMessage = Record<string, unknown>;

class FakeSpeech implements VoiceSpeechProvider {
  readonly transcripts: string[] = [];
  readonly transcriptions: TranscribeSpeechInput[] = [];
  readonly synthesis: SynthesizeSpeechInput[] = [];
  transcribeImpl: (input: TranscribeSpeechInput) => Promise<{ text: string }> = async () => ({
    text: this.transcripts.shift() ?? "Investigate the duplicate short-code race",
  });
  synthesizeImpl: (input: SynthesizeSpeechInput) => Promise<{ audio: Uint8Array; contentType: string }> = async () => ({
    audio: Uint8Array.from([1, 2, 3, 4]),
    contentType: "audio/mpeg",
  });

  async transcribe(input: TranscribeSpeechInput): Promise<{ text: string }> {
    this.transcriptions.push(input);
    return this.transcribeImpl(input);
  }

  async synthesize(input: SynthesizeSpeechInput): Promise<{ audio: Uint8Array; contentType: string }> {
    this.synthesis.push(input);
    return this.synthesizeImpl(input);
  }
}

class StreamingFakeSpeech extends FakeSpeech {
  readonly streams: SynthesizeSpeechInput[] = [];
  synthesizeStreamImpl: (input: SynthesizeSpeechInput) => Promise<StreamingSynthesizedSpeech> = async () => {
    throw new Error("Streaming synthesis was not configured");
  };

  async synthesizeStream(input: SynthesizeSpeechInput): Promise<StreamingSynthesizedSpeech> {
    this.streams.push(input);
    return this.synthesizeStreamImpl(input);
  }
}

function streamingPcm(audio: ReadableStream<Uint8Array>): StreamingSynthesizedSpeech {
  return {
    audio,
    contentType: "audio/pcm",
    encoding: "pcm_s16le",
    sampleRate: 24_000,
    channels: 1,
  };
}

class VoiceClient {
  readonly messages: SocketMessage[] = [];
  private readonly waiters = new Set<{
    predicate: (message: SocketMessage) => boolean;
    resolve: (message: SocketMessage) => void;
    timer: NodeJS.Timeout;
  }>();

  constructor(readonly socket: WebSocket) {
    socket.on("message", (data, isBinary) => {
      let message: SocketMessage;
      if (isBinary) {
        const frame = Buffer.from(data as Buffer);
        const headerLength = frame.readUInt32BE(0);
        const header = JSON.parse(frame.subarray(4, 4 + headerLength).toString("utf8")) as SocketMessage;
        message = { ...header, data: frame.subarray(4 + headerLength) };
      } else {
        message = JSON.parse(Buffer.from(data as Buffer).toString("utf8")) as SocketMessage;
      }
      this.messages.push(message);
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          waiter.resolve(message);
        }
      }
    });
  }

  static async connect(url: string, ticket: string, origin?: string): Promise<VoiceClient> {
    const socket = new WebSocket(url, {
      ...(origin === undefined ? {} : { headers: { origin } }),
    });
    const client = new VoiceClient(socket);
    await once(socket, "open");
    const ready = client.waitFor((message) => message.type === "ready");
    socket.send(JSON.stringify({ type: "authenticate", ticket }));
    await ready;
    return client;
  }

  request(type: string, payload: Record<string, unknown> = {}): Promise<unknown> {
    const requestId = randomUUID();
    const response = this.waitFor((message) => message.type === "rpc_result" && message.requestId === requestId);
    this.socket.send(JSON.stringify({ type, requestId, ...payload }));
    return response.then((message) => {
      if (message.status !== "ok") {
        throw new Error(String(message.error ?? "WebSocket request failed"));
      }
      return message.result;
    });
  }

  event(type: string, utteranceId?: string): Promise<SocketMessage> {
    return this.waitFor((message) => message.type === "voice_event"
      && (message.event as SocketMessage).type === type
      && (utteranceId === undefined || (message.event as SocketMessage).utteranceId === utteranceId));
  }

  audio(utteranceId: string): Promise<SocketMessage> {
    return this.waitFor((message) => message.type === "audio" && message.utteranceId === utteranceId);
  }

  waitFor(predicate: (message: SocketMessage) => boolean, timeoutMs = 3_000): Promise<SocketMessage> {
    const existing = this.messages.find(predicate);
    if (existing) {
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        timer: setTimeout(() => {
          this.waiters.delete(waiter);
          reject(new Error("Timed out waiting for WebSocket voice message"));
        }, timeoutMs),
      };
      this.waiters.add(waiter);
    });
  }

  async close(): Promise<void> {
    if (this.socket.readyState === WebSocket.CLOSED) {
      return;
    }
    const closed = once(this.socket, "close");
    this.socket.close();
    await closed;
  }
}

async function setup(
  t: TestContext,
  options: { turnDetection?: "manual" | "vad"; speech?: FakeSpeech; authTimeoutMs?: number; ttsEnabled?: boolean } = {},
) {
  const coordinator = new Coordinator(":memory:");
  const store = new VoiceStore(":memory:");
  const control = new CoordinatorControl(coordinator, undefined, { repositories: [repository] });
  const provider: VoiceProviderConfiguration = {
    transport: "websocket",
    websocketUrl: VOICE_WEBSOCKET_PATH,
    sttProvider: "openai",
    sttModel: "stt-test",
    ...(options.ttsEnabled === false ? {} : { ttsProvider: "openai", ttsModel: "tts-test" }),
    turnDetection: options.turnDetection ?? "manual",
  };
  const speech = options.speech ?? new FakeSpeech();
  const webSocketVoice = new WebSocketVoiceService({
    control,
    store,
    defaultRepository: repository,
    provider,
    speech,
    ...(options.authTimeoutMs === undefined ? {} : { authTimeoutMs: options.authTimeoutMs }),
    ...(options.ttsEnabled === undefined ? {} : { ttsEnabled: options.ttsEnabled }),
  });
  const api = await startControlApi({ control, token: "command-secret", webSocketVoice });
  t.after(async () => {
    await api.close();
    store.close();
    coordinator.close();
  });
  return { api, control, coordinator, store, provider, speech, webSocketVoice };
}

async function session(api: { url: string }): Promise<Record<string, string>> {
  const response = await fetch(`${api.url}/v1/voice/session`, {
    method: "POST",
    headers: { authorization: "Bearer command-secret", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(response.status, 200);
  return response.json() as Promise<Record<string, string>>;
}

function webSocketUrl(api: { url: string }): string {
  return api.url.replace(/^http:/, "ws:") + VOICE_WEBSOCKET_PATH;
}

function pcm(value = 1_000, samples = 160): Buffer {
  const result = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    result.writeInt16LE(value, index * 2);
  }
  return result;
}

async function waitUntil(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !predicate(); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "Timed out waiting for voice test condition");
}

test("WebSocket voice creates a task, reuses it for cancellation, and returns transcript-linked audio", async (t) => {
  const speech = new FakeSpeech();
  speech.transcripts.push("Investigate duplicate allocation", "Cancel the active task");
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  assert.equal(minted.transport, "websocket");
  assert.equal(minted.turnDetection, "manual");
  assert.equal(minted.token, undefined);
  assert.ok(minted.ticket);

  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "ws-create", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "ws-create" });
    const final = await client.event("TRANSCRIPT_FINAL", "ws-create");
    const response = await client.event("RESPONSE_READY", "ws-create");
    const audio = await client.audio("ws-create");
    const taskId = (response.event as SocketMessage).taskId as string;
    assert.ok(taskId);
    assert.equal((final.event as SocketMessage).data && ((final.event as SocketMessage).data as SocketMessage).transcript, "Investigate duplicate allocation");
    assert.equal(Buffer.from(audio.data as string, "base64").toString("hex"), "01020304");
    assert.equal(context.coordinator.getTask(taskId)?.objective, "Investigate duplicate allocation");
    assert.ok(client.messages.findIndex((message) => message === final) < client.messages.findIndex((message) => message === response));

    const wav = Buffer.from(context.speech.transcriptions[0]!.audio);
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(24), 8_000);

    await client.request("start_turn", { utteranceId: "ws-cancel", taskId, sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "ws-cancel" });
    await client.event("RESPONSE_READY", "ws-cancel");
    assert.equal(context.coordinator.getTask(taskId)?.state, "CANCELLED");
    assert.equal(context.store.getTrace("ws-cancel")?.provider.transport, "websocket");

    const latency = await fetch(`${context.api.url}/v1/voice/latency`, {
      headers: { authorization: "Bearer command-secret" },
    });
    assert.equal(latency.status, 200);
    const report = await latency.json() as { sampleSize: number; provider: VoiceProviderConfiguration };
    assert.equal(report.sampleSize, 2);
    assert.equal(report.provider.transport, "websocket");
  } finally {
    await client.close();
  }
});

test("WebSocket interruption suppresses pending synthesized audio", async (t) => {
  const speech = new FakeSpeech();
  let finishSynthesis!: (value: { audio: Uint8Array; contentType: string }) => void;
  speech.synthesizeImpl = () => new Promise((resolve) => {
    finishSynthesis = resolve;
  });
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "interrupt-me", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "interrupt-me" });
    await client.event("RESPONSE_READY", "interrupt-me");
    await client.request("interrupt", { utteranceId: "interrupt-me" });
    await client.event("PLAYBACK_STOPPED", "interrupt-me");
    finishSynthesis({ audio: Uint8Array.from([1, 2, 3]), contentType: "audio/mpeg" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.messages.some((message) => message.type === "audio" && message.utteranceId === "interrupt-me"), false);
  } finally {
    await client.close();
  }
});

test("WebSocket streaming TTS sends PCM before the provider response completes", async (t) => {
  const speech = new StreamingFakeSpeech();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let providerCompleted = false;
  const audio = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
  });
  speech.synthesizeStreamImpl = async () => streamingPcm(audio);
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "stream-early", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "stream-early" });
    await waitUntil(() => speech.streams.length === 1);
    controller.enqueue(Uint8Array.from([1, 2, 3, 4]));

    const started = await client.waitFor((message) => message.type === "audio_start"
      && message.utteranceId === "stream-early");
    const chunk = await client.waitFor((message) => message.type === "audio_chunk"
      && message.utteranceId === "stream-early");
    assert.equal(started.contentType, "audio/pcm");
    assert.equal(started.encoding, "pcm_s16le");
    assert.equal(started.sampleRate, 24_000);
    assert.equal(started.channels, 1);
    assert.deepEqual([...chunk.data as Buffer], [1, 2, 3, 4]);
    assert.equal(providerCompleted, false);
    assert.equal(client.messages.some((message) => message.type === "audio_end"
      && message.utteranceId === "stream-early"), false);
    assert.equal(client.messages.some((message) => message.type === "voice_event"
      && (message.event as SocketMessage).type === "PLAYBACK_STARTED"), false);

    client.socket.send(JSON.stringify({
      type: "playback_started",
      utteranceId: "stream-early",
      generation: started.generation,
    }));
    await client.event("PLAYBACK_STARTED", "stream-early");
    providerCompleted = true;
    controller.close();
    await client.waitFor((message) => message.type === "audio_end" && message.utteranceId === "stream-early");
  } finally {
    await client.close();
  }
});

test("WebSocket interruption aborts streaming TTS and suppresses every later chunk", async (t) => {
  const speech = new StreamingFakeSpeech();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let streamCancelled = false;
  const audio = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
    },
    cancel() {
      streamCancelled = true;
    },
  });
  speech.synthesizeStreamImpl = async () => streamingPcm(audio);
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "stream-interrupt", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "stream-interrupt" });
    await waitUntil(() => speech.streams.length === 1);
    controller.enqueue(Uint8Array.from([1, 2, 3, 4]));
    await client.waitFor((message) => message.type === "audio_chunk"
      && message.utteranceId === "stream-interrupt");

    await client.request("interrupt", { utteranceId: "stream-interrupt" });
    assert.equal(speech.streams[0]?.signal?.aborted, true);
    controller.enqueue(Uint8Array.from([5, 6, 7, 8]));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(client.messages.filter((message) => message.type === "audio_chunk"
      && message.utteranceId === "stream-interrupt").length, 1);
    assert.equal(client.messages.some((message) => message.type === "audio_end"
      && message.utteranceId === "stream-interrupt"), false);
    assert.equal(streamCancelled, true);
  } finally {
    await client.close();
  }
});

test("WebSocket providers without streaming retain whole-file audio compatibility", async (t) => {
  const speech = new FakeSpeech();
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "whole-file-fallback", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "whole-file-fallback" });
    const audio = await client.audio("whole-file-fallback");
    assert.equal(audio.contentType, "audio/mpeg");
    assert.equal(Buffer.from(audio.data as string, "base64").toString("hex"), "01020304");
    assert.equal(client.messages.some((message) => ["audio_start", "audio_chunk", "audio_end"].includes(String(message.type))
      && message.utteranceId === "whole-file-fallback"), false);
  } finally {
    await client.close();
  }
});

test("browser playback failure activates durable visual-output fallback", async (t) => {
  const context = await setup(t);
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "playback-failure", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "playback-failure" });
    const audio = await client.audio("playback-failure");
    client.socket.send(JSON.stringify({
      type: "playback_error",
      utteranceId: "playback-failure",
      generation: audio.generation,
      error: "Simulated browser decode failure",
    }));
    const fallback = await client.event("FALLBACK_ACTIVATED", "playback-failure");
    assert.equal((fallback.event as SocketMessage).data && ((fallback.event as SocketMessage).data as SocketMessage).visualOnly, true);
    assert.equal(context.store.getTrace("playback-failure")?.fallback, "VOICE_IN_VISUAL_OUT");
  } finally {
    await client.close();
  }
});

test("WebSocket VAD keeps one stream open across task creation and active-task steering", async (t) => {
  const context = await setup(t, { turnDetection: "vad" });
  const minted = await session(context.api);
  assert.equal(minted.turnDetection, "vad");
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  const spokenTurn = Buffer.concat([
    pcm(0), pcm(0), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000),
    ...Array.from({ length: 30 }, () => pcm(0)),
  ]);
  try {
    await client.request("start_stream", { utteranceId: "vad-stream", sampleRate: 8_000 });
    client.socket.send(spokenTurn);
    const firstResponse = await client.event("RESPONSE_READY", "vad-stream-1");
    const taskId = (firstResponse.event as SocketMessage).taskId as string;
    assert.ok(taskId);
    assert.equal(context.coordinator.listTasks().length, 1);
    assert.equal(context.speech.transcriptions.length, 1);

    client.socket.send(spokenTurn);
    const secondResponse = await client.event("RESPONSE_READY", "vad-stream-2");
    assert.equal((secondResponse.event as SocketMessage).taskId, taskId);
    assert.equal(context.speech.transcriptions.length, 2);
    assert.equal(context.coordinator.listTasks().length, 1);
    assert.equal(context.coordinator.store.listSteeringEvents(taskId).length, 1);
    assert.equal(context.coordinator.store.listSteeringEvents(taskId)[0]?.intent, "steer");
    await client.request("end_stream", { utteranceId: "vad-stream" });
  } finally {
    await client.close();
  }
});

test("WebSocket VAD submits reverse-completed transcriptions in endpoint order", async (t) => {
  const speech = new FakeSpeech();
  const finishTranscription = new Map<string, (value: { text: string }) => void>();
  speech.transcribeImpl = (input) => new Promise((resolve) => {
    finishTranscription.set(input.filename, resolve);
  });
  const context = await setup(t, { turnDetection: "vad", speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  const spokenTurn = Buffer.concat([
    pcm(0), pcm(0), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000),
    ...Array.from({ length: 30 }, () => pcm(0)),
  ]);
  try {
    await client.request("start_stream", { utteranceId: "ordered-stream", sampleRate: 8_000 });
    client.socket.send(spokenTurn);
    await client.event("ENDPOINT_DETECTED", "ordered-stream-1");
    await waitUntil(() => finishTranscription.has("ordered-stream-1.wav"));

    client.socket.send(spokenTurn);
    await client.event("ENDPOINT_DETECTED", "ordered-stream-2");
    await waitUntil(() => finishTranscription.has("ordered-stream-2.wav"));
    finishTranscription.get("ordered-stream-2.wav")!({ text: "Steer the first task" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(context.coordinator.listTasks().length, 0);
    assert.equal(client.messages.some((message) => message.type === "voice_event"
      && (message.event as SocketMessage).type === "RESPONSE_READY"), false);

    finishTranscription.get("ordered-stream-1.wav")!({ text: "Create the first task" });
    const firstFinal = await client.event("TRANSCRIPT_FINAL", "ordered-stream-1");
    const secondFinal = await client.event("TRANSCRIPT_FINAL", "ordered-stream-2");
    const secondResponse = await client.event("RESPONSE_READY", "ordered-stream-2");
    const taskId = context.coordinator.listTasks()[0]?.id;
    assert.ok(taskId);
    assert.equal((secondResponse.event as SocketMessage).taskId, taskId);
    assert.equal(context.coordinator.listTasks().length, 1);
    assert.equal(context.coordinator.getTask(taskId)?.objective, "Create the first task");
    assert.equal(context.coordinator.store.listSteeringEvents(taskId).length, 1);
    assert.equal(context.coordinator.store.listSteeringEvents(taskId)[0]?.instruction, "Steer the first task");
    assert.ok(client.messages.indexOf(firstFinal) < client.messages.indexOf(secondFinal));
    assert.ok(client.messages.indexOf(secondFinal) < client.messages.indexOf(secondResponse));
  } finally {
    await client.close();
  }
});

test("WebSocket cancel_stream cancels committed in-flight transcription before late STT completion", async (t) => {
  const speech = new FakeSpeech();
  let finishTranscription!: (value: { text: string }) => void;
  speech.transcribeImpl = () => new Promise((resolve) => {
    finishTranscription = resolve;
  });
  const context = await setup(t, { turnDetection: "vad", speech });
  const existingTask = await context.control.createTask({
    objective: "Existing task for cancellation",
    repository,
    idempotencyKey: "voice:cancel-stream-fixture",
    origin: { interface: "voice", actor: "test", externalId: "cancel-stream-fixture" },
  });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  const spokenTurn = Buffer.concat([
    pcm(0), pcm(0), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000), pcm(2_000),
    ...Array.from({ length: 30 }, () => pcm(0)),
  ]);
  try {
    await client.request("start_stream", {
      utteranceId: "cancel-stream",
      taskId: existingTask.id,
      sampleRate: 8_000,
    });
    client.socket.send(spokenTurn);
    await client.event("ENDPOINT_DETECTED", "cancel-stream-1");
    await waitUntil(() => speech.transcriptions.length === 1);
    await client.request("cancel_stream", { utteranceId: "cancel-stream-1" });
    assert.equal(speech.transcriptions[0]?.signal?.aborted, true);

    finishTranscription({ text: "This late transcript must not steer the task" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(context.coordinator.listTasks().length, 1);
    assert.equal(context.coordinator.store.listSteeringEvents(existingTask.id).length, 0);
    assert.equal(context.store.getTrace("cancel-stream-1"), undefined);
    assert.equal(speech.synthesis.length, 0);
    assert.equal(client.messages.some((message) => message.type === "audio"
      && message.utteranceId === "cancel-stream-1"), false);
    assert.equal(client.messages.some((message) => message.type === "voice_event"
      && (message.event as SocketMessage).utteranceId === "cancel-stream-1"
      && ["TRANSCRIPT_FINAL", "RESPONSE_READY"].includes(String((message.event as SocketMessage).type))), false);
  } finally {
    await client.close();
  }
});

test("voice tickets are short-lived and single-use", async (t) => {
  let now = 1_000;
  const tickets = new VoiceWebSocketTicketService(50, () => now);
  const first = tickets.issue("actor");
  assert.equal(tickets.consume(first.ticket)?.actor, "actor");
  assert.equal(tickets.consume(first.ticket), undefined);
  const expired = tickets.issue("actor");
  now += 51;
  assert.equal(tickets.consume(expired.ticket), undefined);

  const context = await setup(t, { authTimeoutMs: 25 });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    const duplicate = new WebSocket(webSocketUrl(context.api));
    await once(duplicate, "open");
    duplicate.send(JSON.stringify({ type: "authenticate", ticket: minted.ticket }));
    const [code] = await once(duplicate, "close");
    assert.equal(code, 1008);
  } finally {
    await client.close();
  }

  const unauthenticated = new WebSocket(webSocketUrl(context.api));
  await once(unauthenticated, "open");
  const [code] = await once(unauthenticated, "close");
  assert.equal(code, 1008);
});

test("cross-origin WebSocket upgrades are rejected before authentication", async (t) => {
  const context = await setup(t);
  const socket = new WebSocket(webSocketUrl(context.api), { headers: { origin: "https://attacker.example" } });
  const [, response] = await once(socket, "unexpected-response");
  assert.equal((response as { statusCode?: number }).statusCode, 403);
});


test("cancelling an in-flight WebSocket turn prevents late transcription from creating a task", async (t) => {
  const speech = new FakeSpeech();
  let finishTranscription!: (value: { text: string }) => void;
  speech.transcribeImpl = () => new Promise((resolve) => {
    finishTranscription = resolve;
  });
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "cancel-in-flight", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "cancel-in-flight" });
    await client.request("cancel_turn", { utteranceId: "cancel-in-flight" });
    finishTranscription({ text: "This late transcript must not create work" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(context.coordinator.listTasks().length, 0);
    assert.equal(context.store.getTrace("cancel-in-flight"), undefined);
  } finally {
    await client.close();
  }
});

test("WebSocket speech cannot authorize sensitive actions", async (t) => {
  const speech = new FakeSpeech();
  speech.transcripts.push("Approve the deployment and merge the pull request");
  const context = await setup(t, { speech });
  const minted = await session(context.api);
  const client = await VoiceClient.connect(webSocketUrl(context.api), minted.ticket!, context.api.url);
  try {
    await client.request("start_turn", { utteranceId: "sensitive-ws", sampleRate: 8_000 });
    client.socket.send(pcm());
    await client.request("end_turn", { utteranceId: "sensitive-ws" });
    const response = await client.event("RESPONSE_READY", "sensitive-ws");
    const data = (response.event as SocketMessage).data as SocketMessage;
    assert.match(String(data.text), /Typed approval required/);
    assert.equal(context.coordinator.listTasks().length, 0);
  } finally {
    await client.close();
  }
});
