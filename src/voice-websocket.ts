import { randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import WebSocket, { WebSocketServer, type RawData } from "ws";

import type { RepositoryScope } from "./contracts.js";
import type { CrewControl } from "./control-api.js";
import { ValidationError } from "./errors.js";
import type { VoiceProviderConfiguration } from "./voice-contracts.js";
import { VoiceCoordinator } from "./voice-coordinator.js";
import {
  LiveKitVoiceRuntime,
  observeVoiceRuntimeEvent,
  type VoiceRuntimeEvent,
  type VoiceSpeechSession,
} from "./voice-livekit.js";
import type { VoiceSpeechProvider } from "./voice-openai.js";
import { PcmVoiceActivityDetector, pcm16Wav } from "./voice-pcm.js";
import type { PlaybackSpeechHandle } from "./voice-playback.js";
import type { VoiceStore } from "./voice-store.js";

export const VOICE_WEBSOCKET_PATH = "/v1/voice/ws";
const MAX_CONTROL_BYTES = 16 * 1024;
const DEFAULT_MAX_AUDIO_BYTES = 8 * 1024 * 1024;

interface Ticket {
  actor: string;
  taskId?: string;
  sessionId: string;
  expiresAt: number;
}

export class VoiceWebSocketTicketService {
  private readonly tickets = new Map<string, Ticket>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  issue(actor: string, taskId?: string): { ticket: string; sessionId: string; expiresAt: string } {
    this.prune();
    const ticket = randomBytes(32).toString("base64url");
    const expiresAt = this.now() + this.ttlMs;
    const sessionId = `voice-ws-${randomUUID()}`;
    this.tickets.set(ticket, {
      actor,
      ...(taskId === undefined ? {} : { taskId }),
      sessionId,
      expiresAt,
    });
    return { ticket, sessionId, expiresAt: new Date(expiresAt).toISOString() };
  }

  consume(ticket: string): Ticket | undefined {
    this.prune();
    const value = this.tickets.get(ticket);
    if (value === undefined) {
      return undefined;
    }
    this.tickets.delete(ticket);
    return value;
  }

  private prune(): void {
    const now = this.now();
    for (const [key, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) {
        this.tickets.delete(key);
      }
    }
  }
}

export interface WebSocketVoiceServiceOptions {
  control: CrewControl;
  store: VoiceStore;
  defaultRepository: RepositoryScope;
  provider: VoiceProviderConfiguration;
  speech: VoiceSpeechProvider;
  tickets?: VoiceWebSocketTicketService;
  ttsEnabled?: boolean;
  ttsVoice?: string;
  ttsTimeoutMs?: number;
  network?: string;
  maxAudioBytes?: number;
  authTimeoutMs?: number;
}

interface AudioTurn {
  utteranceId: string;
  taskId?: string;
  sampleRate: number;
  speechStartedAt: string;
  chunks: Buffer[];
  bytes: number;
}

interface ClientMessage {
  type?: string;
  requestId?: string;
  utteranceId?: string;
  taskId?: string;
  ticket?: string;
  sampleRate?: number;
  generation?: number;
  error?: string;
}

export class WebSocketVoiceService {
  readonly coordinator: VoiceCoordinator;
  readonly store: VoiceStore;
  readonly provider: VoiceProviderConfiguration;
  readonly tickets: VoiceWebSocketTicketService;

  private readonly options: WebSocketVoiceServiceOptions;
  private readonly sockets = new Set<WebSocket>();
  private webSocketServer: WebSocketServer | undefined;

  constructor(options: WebSocketVoiceServiceOptions) {
    if (options.provider.transport !== "websocket" || !options.provider.websocketUrl?.trim()) {
      throw new ValidationError("WebSocket voice requires transport=websocket and websocketUrl");
    }
    if (options.provider.turnDetection !== "manual" && options.provider.turnDetection !== "vad") {
      throw new ValidationError("WebSocket voice turnDetection must be manual or vad");
    }
    this.options = options;
    this.store = options.store;
    this.provider = options.provider;
    this.tickets = options.tickets ?? new VoiceWebSocketTicketService();
    this.coordinator = new VoiceCoordinator({
      control: options.control,
      store: options.store,
      defaultRepository: options.defaultRepository,
      ttsEnabled: false,
      ...(options.network === undefined ? {} : { network: options.network }),
    });
  }

  attach(server: Server): void {
    if (this.webSocketServer !== undefined) {
      throw new Error("WebSocket voice is already attached to an HTTP server");
    }
    const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
    this.webSocketServer = wss;
    server.on("upgrade", (request, socket, head) => {
      this.upgrade(request, socket, head, wss);
    });
    wss.on("connection", (socket) => this.accept(socket));
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) {
      socket.terminate();
    }
    this.sockets.clear();
    const wss = this.webSocketServer;
    this.webSocketServer = undefined;
    if (wss === undefined) {
      return;
    }
    await new Promise<void>((resolve) => {
      wss.close(() => resolve());
    });
  }

  private upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, wss: WebSocketServer): void {
    const pathname = (request.url ?? "").split("?", 1)[0];
    if (pathname !== VOICE_WEBSOCKET_PATH || !validOrigin(request)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (webSocket) => {
      wss.emit("connection", webSocket, request);
    });
  }

  private accept(socket: WebSocket): void {
    this.sockets.add(socket);
    let authenticated = false;
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        socket.close(1008, "Authentication required");
      }
    }, this.options.authTimeoutMs ?? 5_000);
    authTimer.unref();

    socket.on("message", (data, isBinary) => {
      if (!authenticated) {
        if (isBinary) {
          socket.close(1008, "Authentication required");
          return;
        }
        try {
          const message = parseClientMessage(data);
          if (message.type !== "authenticate" || !message.ticket) {
            throw new Error("The first WebSocket message must authenticate a session ticket");
          }
          const ticket = this.tickets.consume(message.ticket);
          if (ticket === undefined) {
            throw new Error("Voice session ticket is invalid, expired, or already used");
          }
          authenticated = true;
          clearTimeout(authTimer);
          new WebSocketVoiceConnection(socket, ticket, this.options).start();
        } catch (error) {
          sendJson(socket, { type: "error", error: errorMessage(error) });
          socket.close(1008, "Authentication failed");
        }
        return;
      }
    });
    socket.once("close", () => {
      clearTimeout(authTimer);
      this.sockets.delete(socket);
    });
    socket.on("error", () => {
      // The close event performs connection cleanup.
    });
  }
}

class WebSocketVoiceConnection {
  private readonly socket: WebSocket;
  private readonly actor: string;
  private readonly sessionId: string;
  private readonly options: WebSocketVoiceServiceOptions;
  private readonly runtime: LiveKitVoiceRuntime<WebSocketSpeechHandle>;
  private readonly speechSession: WebSocketSpeechSession | undefined;
  private turn: AudioTurn | undefined;
  private detector: PcmVoiceActivityDetector | undefined;
  private streamId = "";
  private streamSequence = 0;
  private sampleRate = 48_000;
  private closed = false;
  private readonly cancelledUtterances = new Set<string>();
  private readonly inFlightTranscriptions = new Map<string, AbortController>();
  private transcriptSubmission: Promise<void> = Promise.resolve();

  constructor(socket: WebSocket, ticket: Ticket, options: WebSocketVoiceServiceOptions) {
    this.socket = socket;
    this.actor = ticket.actor;
    this.sessionId = ticket.sessionId;
    this.options = options;
    const ttsEnabled = options.ttsEnabled !== false && options.provider.ttsProvider !== undefined;
    this.speechSession = ttsEnabled ? new WebSocketSpeechSession(socket, options) : undefined;
    const coordinator = new VoiceCoordinator({
      control: options.control,
      store: options.store,
      defaultRepository: options.defaultRepository,
      ttsEnabled,
      ...(options.ttsTimeoutMs === undefined ? {} : { ttsTimeoutMs: options.ttsTimeoutMs }),
      ...(options.network === undefined ? {} : { network: options.network }),
      ...(this.speechSession === undefined ? {} : {
        speak: async (text: string, context: { utteranceId: string }) => {
          await this.runtime.scheduleSpeech(context.utteranceId, text);
        },
      }),
    });
    this.runtime = new LiveKitVoiceRuntime<WebSocketSpeechHandle>({
      coordinator,
      provider: options.provider,
      actor: ticket.actor,
      ...(ticket.taskId === undefined ? {} : { activeTaskId: ticket.taskId }),
      speechHandledByCoordinator: true,
      observe: (event) => observeVoiceRuntimeEvent(options.store, event),
      publish: async (event) => {
        sendJson(this.socket, { type: "voice_event", event });
      },
      ...(this.speechSession === undefined ? {} : {
        session: this.speechSession.withRuntime(() => this.runtime),
      }),
    });
    socket.once("close", () => {
      this.closed = true;
      this.speechSession?.close();
    });
    socket.on("message", (data, isBinary) => {
      void this.receive(data, isBinary).catch((error: unknown) => {
        this.reportProtocolError(error);
      });
    });
    socket.on("error", () => {
      this.closed = true;
      this.speechSession?.close();
    });
  }

  start(): void {
    sendJson(this.socket, {
      type: "ready",
      sessionId: this.sessionId,
      actor: this.actor,
      provider: this.options.provider,
      ...(this.runtime.getActiveTaskId() === undefined ? {} : { taskId: this.runtime.getActiveTaskId() }),
    });
    void this.runtime.start().catch((error: unknown) => this.reportRuntimeError("runtime", error));
  }

  private async receive(data: RawData, isBinary: boolean): Promise<void> {
    if (this.closed) {
      return;
    }
    if (isBinary) {
      this.receiveAudio(Buffer.from(data as Buffer));
      return;
    }
    const message = parseClientMessage(data);
    if (message.type === "playback_started") {
      const utteranceId = requiredString(message.utteranceId, "utteranceId");
      playbackKey(utteranceId, message.generation);
      await this.runtime.handlePlaybackStarted(utteranceId, message.generation!);
      return;
    }
    if (message.type === "playback_done" || message.type === "playback_error") {
      const key = playbackKey(requiredString(message.utteranceId, "utteranceId"), message.generation);
      if (message.type === "playback_done") {
        this.speechSession?.complete(key);
      } else {
        this.speechSession?.fail(key, new Error(message.error || "Browser audio playback failed"));
      }
      return;
    }
    const requestId = requiredString(message.requestId, "requestId");
    try {
      const result = await this.command(message);
      sendJson(this.socket, { type: "rpc_result", requestId, status: "ok", result });
    } catch (error) {
      sendJson(this.socket, { type: "rpc_result", requestId, status: "error", error: errorMessage(error) });
    }
  }

  private async command(message: ClientMessage): Promise<unknown> {
    const method = requiredString(message.type, "type");
    if (method === "select_task") {
      const taskId = requiredString(message.taskId, "taskId");
      this.runtime.setActiveTaskId(taskId);
      return { taskId };
    }
    if (method === "clear_task") {
      this.runtime.clearActiveTaskId();
      return { taskId: null };
    }
    if (method === "interrupt") {
      const utteranceId = this.turn?.utteranceId ?? optionalString(message.utteranceId) ?? this.streamId ?? randomUUID();
      const result = await this.runtime.handleInterrupt(JSON.stringify({ utteranceId }));
      return JSON.parse(result) as unknown;
    }
    if (method === "start_turn") {
      if (this.options.provider.turnDetection !== "manual") {
        throw new Error("start_turn requires manual turn detection");
      }
      const utteranceId = requiredString(message.utteranceId, "utteranceId");
      this.sampleRate = validSampleRate(message.sampleRate ?? this.sampleRate);
      await this.beginTurn(utteranceId, this.runtime.getActiveTaskId(), new Date().toISOString(), message.taskId);
      return { status: "started", utteranceId };
    }
    if (method === "end_turn") {
      const utteranceId = requiredString(message.utteranceId, "utteranceId");
      const turn = await this.commitTurn(utteranceId);
      void this.transcribe(turn).catch((error: unknown) => this.reportRuntimeError(turn.utteranceId, error));
      return { status: "committed", utteranceId };
    }
    if (method === "cancel_turn") {
      const utteranceId = this.turn?.utteranceId ?? this.detector?.activeUtteranceId ?? optionalString(message.utteranceId) ?? this.streamId;
      if (!utteranceId) {
        throw new Error("No turn is active");
      }
      this.cancelTranscription(utteranceId);
      await this.detector?.cancel();
      this.turn = undefined;
      this.streamId = "";
      const result = await this.runtime.handleManualTurn("cancel_turn", JSON.stringify({ utteranceId }));
      return JSON.parse(result) as unknown;
    }
    if (method === "start_stream") {
      if (this.options.provider.turnDetection !== "vad") {
        throw new Error("start_stream requires VAD turn detection");
      }
      this.streamId = requiredString(message.utteranceId, "utteranceId");
      this.streamSequence = 0;
      this.sampleRate = validSampleRate(message.sampleRate ?? this.sampleRate);
      if (message.taskId !== undefined) {
        this.runtime.setActiveTaskId(requiredString(message.taskId, "taskId"));
      }
      this.detector = new PcmVoiceActivityDetector({
        sampleRate: this.sampleRate,
        createUtteranceId: () => `${this.streamId}-${++this.streamSequence}`,
        onStart: async (utteranceId, speechStartedAt) => {
          await this.runtime.interrupt(utteranceId, "user_speech");
          await this.beginTurn(utteranceId, this.runtime.getActiveTaskId(), speechStartedAt);
        },
        onAudio: (chunk) => this.appendAudio(Buffer.from(chunk)),
        onEndpoint: async (utteranceId, endpointAt) => {
          const turn = await this.commitTurn(utteranceId, endpointAt);
          void this.transcribe(turn).catch((error: unknown) => this.reportRuntimeError(turn.utteranceId, error));
        },
        onError: (error) => this.reportRuntimeError(this.streamId || "vad", error),
      });
      return { status: "started", streamId: this.streamId };
    }
    if (method === "cancel_stream") {
      if (this.options.provider.turnDetection !== "vad") {
        throw new Error("cancel_stream requires VAD turn detection");
      }
      const utteranceId = this.turn?.utteranceId ?? this.detector?.activeUtteranceId;
      if (utteranceId) {
        this.cancelTranscription(utteranceId);
      }
      for (const inFlightUtteranceId of this.inFlightTranscriptions.keys()) {
        this.cancelTranscription(inFlightUtteranceId);
      }
      await this.detector?.cancel();
      for (const inFlightUtteranceId of this.inFlightTranscriptions.keys()) {
        this.cancelTranscription(inFlightUtteranceId);
      }
      this.detector = undefined;
      this.turn = undefined;
      this.streamId = "";
      if (utteranceId) {
        const result = await this.runtime.handleManualTurn("cancel_turn", JSON.stringify({ utteranceId }));
        return JSON.parse(result) as unknown;
      }
      await this.runtime.interrupt(optionalString(message.utteranceId) ?? "stream", "cancel_stream");
      return { status: "cancelled" };
    }
    if (method === "end_stream") {
      await this.detector?.flush();
      this.detector = undefined;
      this.streamId = "";
      return { status: "ended" };
    }
    throw new Error(`Unsupported WebSocket voice operation: ${method}`);
  }

  private receiveAudio(chunk: Buffer): void {
    if (chunk.byteLength === 0 || chunk.byteLength % 2 !== 0) {
      throw new Error("PCM16 audio frames must be non-empty and contain complete samples");
    }
    if (this.options.provider.turnDetection === "vad") {
      if (this.detector === undefined) {
        throw new Error("Call start_stream before sending VAD audio");
      }
      this.detector.push(chunk);
      return;
    }
    this.appendAudio(chunk);
  }

  private appendAudio(chunk: Buffer): void {
    const turn = this.turn;
    if (turn === undefined) {
      throw new Error("Call start_turn before sending microphone audio");
    }
    const maximum = this.options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
    if (turn.bytes + chunk.byteLength > maximum) {
      this.socket.close(1009, "Voice turn exceeds the audio limit");
      throw new Error(`Voice turn exceeds ${maximum} audio bytes`);
    }
    turn.chunks.push(chunk);
    turn.bytes += chunk.byteLength;
  }

  private async beginTurn(
    utteranceId: string,
    taskId: string | undefined,
    speechStartedAt: string,
    selectedTaskId?: string,
  ): Promise<void> {
    if (this.turn !== undefined) {
      throw new Error("A voice turn is already active");
    }
    if (selectedTaskId !== undefined) {
      this.runtime.setActiveTaskId(selectedTaskId);
    }
    this.turn = {
      utteranceId,
      ...(taskId === undefined ? {} : { taskId }),
      sampleRate: this.sampleRate,
      speechStartedAt,
      chunks: [],
      bytes: 0,
    };
    await this.runtime.handleManualTurn("start_turn", JSON.stringify({
      utteranceId,
      ...(taskId === undefined ? {} : { taskId }),
    }));
  }

  private async commitTurn(utteranceId: string, endpointAt = new Date().toISOString()): Promise<AudioTurn & { endpointAt: string }> {
    const turn = this.turn;
    if (turn === undefined || turn.utteranceId !== utteranceId) {
      throw new Error("The completed turn is not active");
    }
    this.turn = undefined;
    if (turn.bytes === 0) {
      throw new Error("The voice turn contains no audio");
    }
    await this.runtime.handleManualTurn("end_turn", JSON.stringify({ utteranceId }));
    return { ...turn, endpointAt };
  }

  private transcribe(turn: AudioTurn & { endpointAt: string }): Promise<void> {
    const controller = new AbortController();
    this.inFlightTranscriptions.set(turn.utteranceId, controller);
    const previousSubmission = this.transcriptSubmission;
    const transcriptionStartedAt = new Date().toISOString();
    const completion = (async () => {
      try {
        const result = await this.options.speech.transcribe({
          audio: pcm16Wav(turn.chunks, turn.sampleRate),
          contentType: "audio/wav",
          filename: `${turn.utteranceId}.wav`,
          model: this.options.provider.sttModel,
          signal: controller.signal,
        });
        await previousSubmission;
        if (this.closed || this.cancelledUtterances.has(turn.utteranceId)) {
          return;
        }
        await this.runtime.handleFinalTranscript({
          utteranceId: turn.utteranceId,
          transcript: result.text,
          actor: this.actor,
          endpointAt: turn.endpointAt,
          speechStartedAt: turn.speechStartedAt,
          transcriptionStartedAt,
          ...(turn.taskId === undefined ? {} : { taskId: turn.taskId }),
          provider: this.options.provider,
        });
      } catch (error) {
        if (this.closed || controller.signal.aborted || this.cancelledUtterances.has(turn.utteranceId)) {
          return;
        }
        throw error;
      } finally {
        if (this.inFlightTranscriptions.get(turn.utteranceId) === controller) {
          this.inFlightTranscriptions.delete(turn.utteranceId);
        }
      }
    })();
    this.transcriptSubmission = completion.catch(() => undefined);
    return completion;
  }

  private cancelTranscription(utteranceId: string): void {
    this.cancelledUtterances.add(utteranceId);
    this.inFlightTranscriptions.get(utteranceId)?.abort();
  }

  private reportProtocolError(error: unknown): void {
    if (this.socket.readyState !== WebSocket.OPEN) {
      return;
    }
    sendJson(this.socket, { type: "error", error: errorMessage(error) });
  }

  private reportRuntimeError(utteranceId: string, error: unknown): void {
    void this.runtime.reportError(utteranceId, error, this.runtime.getActiveTaskId()).catch(() => {
      // A disconnected browser still has the durable task and text transcript.
    });
  }
}

class WebSocketSpeechHandle implements PlaybackSpeechHandle {
  private readonly callbacks = new Set<() => void>();
  private readonly donePromise: Promise<void>;
  private readonly controller = new AbortController();
  private settle!: () => void;
  private reject!: (error: Error) => void;
  private finished = false;

  constructor(readonly key: string) {
    this.donePromise = new Promise<void>((resolve, reject) => {
      this.settle = resolve;
      this.reject = reject;
    });
    void this.donePromise.catch(() => undefined);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  interrupt(_force?: boolean): void {
    this.controller.abort();
    this.complete();
  }

  addDoneCallback(callback: () => void): void {
    this.callbacks.add(callback);
  }

  done(): boolean {
    return this.finished;
  }

  wait(): Promise<void> {
    return this.donePromise;
  }

  complete(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.settle();
    for (const callback of this.callbacks) {
      callback();
    }
  }

  fail(error: Error): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.reject(error);
    for (const callback of this.callbacks) {
      callback();
    }
  }
}

class WebSocketSpeechSession {
  private readonly handles = new Map<string, WebSocketSpeechHandle>();

  constructor(
    private readonly socket: WebSocket,
    private readonly options: WebSocketVoiceServiceOptions,
  ) {}

  withRuntime(getRuntime: () => LiveKitVoiceRuntime<WebSocketSpeechHandle>): VoiceSpeechSession<WebSocketSpeechHandle> {
    return {
      reportsPlaybackStart: true,
      say: (text, context) => {
        if (context === undefined) {
          throw new Error("WebSocket speech requires utterance and generation context");
        }
        const key = playbackKey(context.utteranceId, context.generation);
        const handle = new WebSocketSpeechHandle(key);
        this.handles.set(key, handle);
        void this.synthesize(text, context.utteranceId, context.generation, handle, getRuntime).catch((error: unknown) => {
          if (!handle.done() && getRuntime().playback.isCurrent(context.generation) && this.socket.readyState === WebSocket.OPEN) {
            sendJson(this.socket, {
              type: "audio_end",
              utteranceId: context.utteranceId,
              generation: context.generation,
              error: errorMessage(error),
            });
          }
          handle.fail(error instanceof Error ? error : new Error(String(error)));
        }).finally(() => {
          if (handle.done()) {
            this.handles.delete(key);
          }
        });
        return handle;
      },
      interrupt: () => {
        for (const handle of this.handles.values()) {
          handle.interrupt(true);
        }
        this.handles.clear();
      },
      waitForPlayout: (handle) => handle.wait(),
      commitUserTurn: () => undefined,
      clearUserTurn: () => undefined,
    };
  }

  complete(key: string): void {
    const handle = this.handles.get(key);
    handle?.interrupt(true);
    this.handles.delete(key);
  }

  fail(key: string, error: Error): void {
    const handle = this.handles.get(key);
    handle?.fail(error);
    this.handles.delete(key);
  }

  close(): void {
    for (const handle of this.handles.values()) {
      handle.interrupt(true);
    }
    this.handles.clear();
  }

  private async synthesize(
    text: string,
    utteranceId: string,
    generation: number,
    handle: WebSocketSpeechHandle,
    getRuntime: () => LiveKitVoiceRuntime<WebSocketSpeechHandle>,
  ): Promise<void> {
    const input = {
      text,
      model: this.options.provider.ttsModel ?? "gpt-4o-mini-tts",
      voice: this.options.ttsVoice ?? "alloy",
      signal: handle.signal,
    };
    if (this.options.speech.synthesizeStream !== undefined) {
      const result = await this.options.speech.synthesizeStream(input);
      await this.streamSpeech(result.audio, {
        contentType: result.contentType,
        encoding: result.encoding,
        sampleRate: result.sampleRate,
        channels: result.channels,
      }, utteranceId, generation, handle, getRuntime);
      return;
    }
    const result = await this.options.speech.synthesize(input);
    if (!this.canSend(handle, generation, getRuntime)) {
      handle.complete();
      return;
    }
    sendJson(this.socket, {
      type: "audio",
      utteranceId,
      generation,
      contentType: result.contentType,
      data: Buffer.from(result.audio).toString("base64"),
    });
  }

  private async streamSpeech(
    audio: ReadableStream<Uint8Array>,
    format: { contentType: string; encoding: string; sampleRate: number; channels: number },
    utteranceId: string,
    generation: number,
    handle: WebSocketSpeechHandle,
    getRuntime: () => LiveKitVoiceRuntime<WebSocketSpeechHandle>,
  ): Promise<void> {
    const reader = audio.getReader();
    let started = false;
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) {
          break;
        }
        if (result.value.byteLength === 0) {
          continue;
        }
        if (!this.canSend(handle, generation, getRuntime)) {
          await reader.cancel();
          handle.complete();
          return;
        }
        if (!started) {
          sendJson(this.socket, {
            type: "audio_start",
            utteranceId,
            generation,
            ...format,
          });
          started = true;
        }
        if (!this.canSend(handle, generation, getRuntime)) {
          await reader.cancel();
          handle.complete();
          return;
        }
        this.socket.send(encodeAudioChunk(utteranceId, generation, result.value));
      }
      if (!started) {
        throw new Error("Speech synthesis returned an empty audio stream");
      }
      if (this.canSend(handle, generation, getRuntime)) {
        sendJson(this.socket, { type: "audio_end", utteranceId, generation });
      }
    } finally {
      reader.releaseLock();
    }
  }

  private canSend(
    handle: WebSocketSpeechHandle,
    generation: number,
    getRuntime: () => LiveKitVoiceRuntime<WebSocketSpeechHandle>,
  ): boolean {
    return !handle.done() && getRuntime().playback.isCurrent(generation) && this.socket.readyState === WebSocket.OPEN;
  }
}

function encodeAudioChunk(utteranceId: string, generation: number, audio: Uint8Array): Buffer {
  const header = Buffer.from(JSON.stringify({ type: "audio_chunk", utteranceId, generation }), "utf8");
  const frame = Buffer.allocUnsafe(4 + header.byteLength + audio.byteLength);
  frame.writeUInt32BE(header.byteLength, 0);
  frame.set(header, 4);
  frame.set(audio, 4 + header.byteLength);
  return frame;
}

function parseClientMessage(data: RawData): ClientMessage {
  const text = Buffer.from(data as Buffer).toString("utf8");
  if (Buffer.byteLength(text) > MAX_CONTROL_BYTES) {
    throw new Error("WebSocket control message is too large");
  }
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("WebSocket control messages must be JSON objects");
  }
  return value as ClientMessage;
}

function validOrigin(request: IncomingMessage): boolean {
  const origin = request.headers.origin;
  if (origin === undefined) {
    return true;
  }
  try {
    const parsed = new URL(origin);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.host === request.headers.host;
  } catch {
    return false;
  }
}

function validSampleRate(value: number): number {
  if (!Number.isInteger(value) || value < 8_000 || value > 96_000) {
    throw new Error("sampleRate must be an integer between 8000 and 96000");
  }
  return value;
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function playbackKey(utteranceId: string, generation: number | undefined): string {
  if (!Number.isInteger(generation) || (generation ?? 0) < 1) {
    throw new Error("generation must be a positive integer");
  }
  return `${utteranceId}:${generation}`;
}

function sendJson(socket: WebSocket, value: unknown): void {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify(value));
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
