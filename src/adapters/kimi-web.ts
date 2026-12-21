import { CrewError } from "../errors.js";
import { newId, now } from "../ids.js";
import type {
  WorkerContentBlock,
  WorkerOperationOptions,
  WorkerSession,
  WorkerSessionEvent,
  WorkerSessionListener,
  WorkerSteeringResult,
  WorkerTurnResult,
} from "../worker-session.js";

export interface KimiWebSocket {
  readonly readyState: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export type KimiWebSocketFactory = (url: string, protocols: readonly string[]) => KimiWebSocket;

export interface KimiWebClientOptions {
  /** Server origin, for example http://127.0.0.1:58627. */
  baseUrl: string;
  token: string;
  fetch?: typeof fetch;
  webSocketFactory?: KimiWebSocketFactory;
  idFactory?: () => string;
}

export interface KimiWebEnvelope<T> {
  code: 0;
  msg: string;
  data: T;
  request_id: string;
}

export type KimiWebPromptStatus = "running" | "queued" | "blocked" | "failed";

export interface KimiWebAcceptedPrompt {
  prompt_id: string;
  user_message_id: string;
  status: KimiWebPromptStatus;
  content: unknown[];
  created_at: string;
}

export interface KimiWebSteeringResult extends WorkerSteeringResult {
  promptId: string;
  acceptanceStatus: KimiWebPromptStatus;
}

interface PendingPrompt {
  promptId: string;
  userMessageId?: string;
  contentKey: string;
  status?: KimiWebPromptStatus;
  turnId?: string;
  waitForTurn: boolean;
  settled: boolean;
  promise: Promise<WorkerTurnResult>;
  resolve: (result: WorkerTurnResult) => void;
  reject: (error: Error) => void;
}

interface ItemState {
  type?: string;
  text: string;
  emittedLength: number;
}

interface TurnState {
  promptIds: Set<string>;
  primaryPromptId?: string;
  items: Map<string, ItemState>;
}

export class KimiWebSession implements WorkerSession {
  private readonly listeners = new Set<WorkerSessionListener>();
  private readonly prompts = new Map<string, PendingPrompt>();
  private readonly steering = new Map<string, Promise<KimiWebSteeringResult>>();
  private readonly turns = new Map<string, TurnState>();
  private closed = false;

  constructor(
    readonly sessionId: string,
    private readonly owner: KimiWebClient,
  ) {}

  subscribe(listener: WorkerSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  prompt(content: readonly WorkerContentBlock[], options: WorkerOperationOptions = {}): Promise<WorkerTurnResult> {
    this.assertOpen();
    const wire = contentForWire(content);
    const promptId = options.operationId ?? this.owner.nextOperationId();
    const contentKey = JSON.stringify(wire);
    const existing = this.prompts.get(promptId);
    if (existing) {
      if (existing.contentKey !== contentKey) throw promptIdConflict(promptId);
      return existing.promise;
    }
    let resolve!: (result: WorkerTurnResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<WorkerTurnResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const pending: PendingPrompt = {
      promptId,
      contentKey,
      waitForTurn: true,
      settled: false,
      promise,
      resolve,
      reject,
    };
    this.prompts.set(promptId, pending);
    this.operation(promptId, "prompt", "SUBMITTED", "submitting prompt");
    void this.submitPrompt(pending, wire);
    return promise;
  }

  steer(content: readonly WorkerContentBlock[], options: WorkerOperationOptions = {}): Promise<KimiWebSteeringResult> {
    this.assertOpen();
    const wire = contentForWire(content);
    const promptId = options.operationId ?? this.owner.nextOperationId();
    const contentKey = JSON.stringify(wire);
    const existing = this.steering.get(promptId);
    const existingPrompt = this.prompts.get(promptId);
    if (existing || existingPrompt) {
      if (existingPrompt && existingPrompt.contentKey !== contentKey) throw promptIdConflict(promptId);
      if (existing) return existing;
      throw promptIdConflict(promptId);
    }
    const pending = this.newPending(promptId, contentKey, false);
    this.prompts.set(promptId, pending);
    this.operation(promptId, "steer", "SUBMITTED", "submitting direct steer");
    const submission = this.submitSteer(pending, wire);
    this.steering.set(promptId, submission);
    return submission;
  }

  async cancel(options: WorkerOperationOptions = {}): Promise<void> {
    this.assertOpen();
    const target = [...this.prompts.values()].find((prompt) => !prompt.settled && prompt.status === "running");
    if (!target) {
      throw new CrewError("No accepted running prompt is available to abort", "KIMI_WEB_NO_RUNNING_PROMPT", "conflict");
    }
    const operationId = options.operationId ?? this.owner.nextOperationId();
    this.operation(operationId, "cancel", "SUBMITTED", target.promptId);
    const data = await this.owner.post(
      `/api/v1/sessions/${encodeURIComponent(this.sessionId)}/prompts/${encodeURIComponent(target.promptId)}:abort`,
      undefined,
    );
    if (!isRecord(data) || data.aborted !== true) {
      const error = malformedResponse("abort response data must be { aborted: true }");
      this.operation(operationId, "cancel", "FAILED", error.message);
      throw error;
    }
    this.operation(operationId, "cancel", "COMPLETED", target.promptId);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const operationId = this.owner.nextOperationId();
    this.operation(operationId, "close", "SUBMITTED");
    for (const prompt of this.prompts.values()) {
      if (!prompt.settled) this.settle(prompt, { operationId: prompt.promptId, status: "CANCELLED", stopReason: "session_closed" });
    }
    this.owner.forgetSession(this.sessionId);
    this.operation(operationId, "close", "COMPLETED");
  }

  /** @internal */
  acceptFrame(frame: Record<string, unknown>): void {
    if (frame.session_id !== this.sessionId) return;
    const type = frame.type;
    if ((type === "turn.started" || type === "turn.ended") && isRecord(frame.turn)) {
      const turn = frame.turn;
      const turnId = stringField(turn.turn_id);
      if (!turnId) return;
      this.turnState(turnId);
      if (type === "turn.ended") this.finishTurn(turnId, turn);
      return;
    }
    if ((type === "item.started" || type === "item.ended") && isRecord(frame.item)) {
      const turnId = stringField(frame.turn_id);
      const itemId = stringField(frame.item.item_id);
      if (!turnId || !itemId) return;
      const state = this.turnState(turnId);
      const item = this.itemState(state, itemId, frame.item);
      if (frame.item.type === "user_message") this.associateUserMessage(turnId, frame.item);
      if (frame.item.type === "assistant_message") {
        const fullText = stringField(frame.item.text);
        if (fullText !== undefined) item.text = fullText;
        this.flushAssistantText(turnId, itemId);
      }
      return;
    }
    if (type === "item.delta") {
      const turnId = stringField(frame.turn_id);
      const itemId = stringField(frame.item_id);
      const delta = stringField(frame.delta);
      if (!turnId || !itemId || delta === undefined) return;
      const state = this.turnState(turnId);
      const item = state.items.get(itemId);
      if (item?.type === "assistant_message" && frame.field === "text") {
        item.text += delta;
        this.flushAssistantText(turnId, itemId);
      }
      return;
    }
    if (type === "turns" && Array.isArray(frame.turns)) {
      for (const turn of frame.turns) {
        if (!isRecord(turn)) continue;
        const turnId = stringField(turn.turn_id);
        if (!turnId) continue;
        const state = this.turnState(turnId);
        if (Array.isArray(turn.items)) {
          for (const value of turn.items) {
            if (!isRecord(value)) continue;
            const itemId = stringField(value.item_id);
            if (!itemId) continue;
            const item = this.itemState(state, itemId, value);
            if (value.type === "user_message") this.associateUserMessage(turnId, value);
            if (value.type === "assistant_message") {
              const fullText = stringField(value.text);
              if (fullText !== undefined) item.text = fullText;
              this.flushAssistantText(turnId, itemId);
            }
          }
        }
        if (turn.status === "ended") this.finishTurn(turnId, turn);
      }
    }
  }

  /** @internal */
  transportFailure(error: Error): void {
    for (const prompt of this.prompts.values()) {
      if (!prompt.settled) this.fail(prompt, error);
    }
  }

  private async submitPrompt(prompt: PendingPrompt, content: unknown[]): Promise<void> {
    try {
      await this.owner.subscribe(this.sessionId);
      const data = await this.owner.post(`/api/v1/sessions/${encodeURIComponent(this.sessionId)}/prompts`, {
        prompt_id: prompt.promptId,
        content,
      });
      const accepted = readAcceptedPrompt(data, prompt.promptId);
      if (prompt.settled) return;
      prompt.userMessageId = accepted.user_message_id;
      prompt.status = accepted.status;
      if (accepted.status === "blocked" || accepted.status === "failed") {
        this.settle(prompt, {
          operationId: prompt.promptId,
          status: "FAILED",
          stopReason: accepted.status,
        });
      } else {
        this.operation(
          prompt.promptId,
          "prompt",
          accepted.status === "queued" ? "QUEUED" : "SUBMITTED",
          `accepted ${accepted.status}`,
        );
        if (prompt.turnId) this.turns.get(prompt.turnId)?.promptIds.add(prompt.promptId);
      }
    } catch (error) {
      if (!prompt.settled) this.fail(prompt, asError(error));
    }
  }

  private async submitSteer(prompt: PendingPrompt, content: unknown[]): Promise<KimiWebSteeringResult> {
    try {
      await this.owner.subscribe(this.sessionId);
      const data = await this.owner.post(`/api/v1/sessions/${encodeURIComponent(this.sessionId)}/steer`, {
        prompt_id: prompt.promptId,
        content,
      });
      const accepted = readAcceptedPrompt(data, prompt.promptId);
      prompt.userMessageId = accepted.user_message_id;
      prompt.status = accepted.status;
      if (accepted.status === "blocked" || accepted.status === "failed") {
        const error = new CrewError(
          `Direct steer was ${accepted.status}`,
          "KIMI_WEB_STEER_REJECTED",
          "worker_crash",
        );
        this.fail(prompt, error);
        throw error;
      }
      if (accepted.status === "running") {
        this.operation(prompt.promptId, "steer", "INJECTED", "accepted running");
        prompt.settled = true;
        prompt.resolve({ operationId: prompt.promptId, status: "COMPLETED" });
        return {
          operationId: prompt.promptId,
          promptId: prompt.promptId,
          status: "INJECTED",
          outcome: "injected",
          acceptanceStatus: "running",
        };
      }
      this.operation(prompt.promptId, "steer", "DEFERRED", "accepted queued");
      prompt.settled = true;
      prompt.resolve({ operationId: prompt.promptId, status: "COMPLETED" });
      return {
        operationId: prompt.promptId,
        promptId: prompt.promptId,
        status: "DEFERRED",
        outcome: "promptRequired",
        reason: "promptRequired",
        acceptanceStatus: "queued",
      };
    } catch (error) {
      const failure = asError(error);
      if (!prompt.settled) this.fail(prompt, failure);
      this.operation(prompt.promptId, "steer", "FAILED", failure.message);
      throw failure;
    }
  }

  private newPending(promptId: string, contentKey: string, waitForTurn: boolean): PendingPrompt {
    let resolve!: (result: WorkerTurnResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<WorkerTurnResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promptId, contentKey, waitForTurn, settled: false, promise, resolve, reject };
  }

  private associateUserMessage(turnId: string, item: Record<string, unknown>): void {
    const promptIds = Array.isArray(item.prompt_ids)
      ? item.prompt_ids.filter((id): id is string => typeof id === "string")
      : [];
    const itemId = stringField(item.item_id);
    const state = this.turnState(turnId);
    for (const prompt of this.prompts.values()) {
      if ((prompt.userMessageId && itemId === prompt.userMessageId) || promptIds.includes(prompt.promptId)) {
        prompt.turnId = turnId;
        state.promptIds.add(prompt.promptId);
        if (item.placement === "opener") state.primaryPromptId = prompt.promptId;
      }
    }
    for (const itemId of state.items.keys()) this.flushAssistantText(turnId, itemId);
  }

  private finishTurn(turnId: string, turn: Record<string, unknown>): void {
    const state = this.turnState(turnId);
    const outcome = turn.outcome;
    if (outcome !== "completed" && outcome !== "interrupted" && outcome !== "failed") return;
    const endReason = stringField(turn.end_reason);
    for (const promptId of state.promptIds) {
      const prompt = this.prompts.get(promptId);
      if (!prompt || prompt.settled) continue;
      this.settle(prompt, {
        operationId: prompt.promptId,
        status: outcome === "completed" ? "COMPLETED" : outcome === "interrupted" ? "CANCELLED" : "FAILED",
        stopReason: endReason ?? outcome,
      });
    }
  }

  private turnState(turnId: string): TurnState {
    let state = this.turns.get(turnId);
    if (!state) {
      state = { promptIds: new Set(), items: new Map() };
      this.turns.set(turnId, state);
    }
    return state;
  }

  private itemState(state: TurnState, itemId: string, item: Record<string, unknown>): ItemState {
    let current = state.items.get(itemId);
    if (!current) {
      current = { text: "", emittedLength: 0 };
      state.items.set(itemId, current);
    }
    if (typeof item.type === "string") current.type = item.type;
    return current;
  }

  private flushAssistantText(turnId: string, itemId: string): void {
    const state = this.turnState(turnId);
    const item = state.items.get(itemId);
    if (!item || item.type !== "assistant_message") return;
    const operationId = state.primaryPromptId ?? state.promptIds.values().next().value as string | undefined;
    if (!operationId) return;
    const text = item.text.slice(item.emittedLength);
    if (!text) return;
    item.emittedLength = item.text.length;
    this.emit({
      type: "update",
      sessionId: this.sessionId,
      operationId,
      at: now(),
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
        turn_id: turnId,
        item_id: itemId,
      },
    });
  }

  private settle(prompt: PendingPrompt, result: WorkerTurnResult): void {
    if (prompt.settled) return;
    prompt.settled = true;
    prompt.resolve(result);
    this.operation(prompt.promptId, "prompt", result.status, result.stopReason);
  }

  private fail(prompt: PendingPrompt, error: Error): void {
    if (prompt.settled) return;
    prompt.settled = true;
    if (prompt.waitForTurn) {
      prompt.reject(error);
      this.operation(prompt.promptId, "prompt", "FAILED", error.message);
    } else {
      prompt.resolve({ operationId: prompt.promptId, status: "FAILED", stopReason: error.message });
    }
  }

  private operation(
    operationId: string,
    kind: "prompt" | "steer" | "cancel" | "close",
    status: "QUEUED" | "SUBMITTED" | "COMPLETED" | "CANCELLED" | "FAILED" | "DEFERRED" | "INJECTED",
    detail?: string,
  ): void {
    this.emit({
      type: "operation",
      sessionId: this.sessionId,
      operationId,
      kind,
      status,
      at: now(),
      ...(detail ? { detail } : {}),
    });
  }

  private emit(event: WorkerSessionEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Observers cannot interrupt protocol processing.
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new CrewError("The Kimi web session is closed", "KIMI_WEB_SESSION_CLOSED", "transport");
    }
  }
}

export class KimiWebClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly webSocketFactory: KimiWebSocketFactory;
  private readonly idFactory: () => string;
  private readonly sessions = new Map<string, KimiWebSession>();
  private readonly commands = new Map<string, { resolve: () => void; reject: (error: Error) => void }>();
  private socket: KimiWebSocket | undefined;
  private socketPromise: Promise<KimiWebSocket> | undefined;
  private readonly subscriptions = new Map<string, Promise<void>>();
  private commandSequence = 0;
  private closed = false;

  constructor(options: KimiWebClientOptions) {
    if (!options.baseUrl || !options.token) {
      throw new CrewError("Kimi web baseUrl and token are required", "KIMI_WEB_CONFIG_INVALID", "validation");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new CrewError("A fetch implementation is required", "KIMI_WEB_CONFIG_INVALID", "validation");
    }
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
    this.idFactory = options.idFactory ?? (() => newId("op"));
  }

  session(sessionId: string): KimiWebSession {
    if (!sessionId) throw new CrewError("A sessionId is required", "KIMI_WEB_CONFIG_INVALID", "validation");
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const session = new KimiWebSession(sessionId, this);
    this.sessions.set(sessionId, session);
    return session;
  }

  async createSession(cwd: string): Promise<KimiWebSession> {
    if (!cwd) throw new CrewError("A session cwd is required", "KIMI_WEB_CONFIG_INVALID", "validation");
    const data = await this.post("/api/v1/sessions", { metadata: { cwd } });
    if (!isRecord(data) || typeof data.id !== "string" || !data.id) {
      throw malformedResponse("create session response data.id must be a non-empty string");
    }
    return this.session(data.id);
  }

  prompt(sessionId: string, content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerTurnResult> {
    return this.session(sessionId).prompt(content, options);
  }

  steer(sessionId: string, content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<KimiWebSteeringResult> {
    return this.session(sessionId).steer(content, options);
  }

  abort(sessionId: string, options?: WorkerOperationOptions): Promise<void> {
    return this.session(sessionId).cancel(options);
  }

  nextOperationId(): string {
    return this.idFactory();
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
    this.subscriptions.delete(sessionId);
    if (this.socket?.readyState === 1) {
      this.socket.send(JSON.stringify({
        type: "unsubscribe",
        request_id: `unsubscribe-${++this.commandSequence}`,
        session_id: sessionId,
      }));
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const session of [...this.sessions.values()]) await session.close();
    this.socket?.close();
    this.socket = undefined;
    this.socketPromise = undefined;
  }

  /** @internal */
  async subscribe(sessionId: string): Promise<void> {
    if (this.closed) throw new CrewError("The Kimi web client is closed", "KIMI_WEB_CLOSED", "transport");
    const existing = this.subscriptions.get(sessionId);
    if (existing) return existing;
    this.session(sessionId);
    const subscription = (async () => {
      const socket = await this.ensureSocket();
      const requestId = `subscribe-${++this.commandSequence}`;
      const response = this.command(requestId);
      socket.send(JSON.stringify({ type: "subscribe", request_id: requestId, session_id: sessionId }));
      await response;
    })();
    this.subscriptions.set(sessionId, subscription);
    try {
      await subscription;
    } catch (error) {
      this.subscriptions.delete(sessionId);
      throw error;
    }
  }

  /** @internal */
  async post(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          accept: "application/json",
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new CrewError(
        `Kimi web request failed: ${error instanceof Error ? error.message : String(error)}`,
        "KIMI_WEB_TRANSPORT_ERROR",
        "transport",
      );
    }
    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      throw malformedResponse("response body is not valid JSON");
    }
    if (!isRecord(envelope) || typeof envelope.code !== "number" || typeof envelope.msg !== "string"
      || typeof envelope.request_id !== "string" || !("data" in envelope)) {
      throw malformedResponse("response must contain code, msg, data, and request_id");
    }
    if (envelope.code !== 0) {
      const conflict = envelope.code === 40927;
      throw new CrewError(
        `Kimi web API ${envelope.code}: ${envelope.msg}`,
        conflict ? "KIMI_WEB_PROMPT_ID_CONFLICT" : `KIMI_WEB_API_${envelope.code}`,
        conflict ? "conflict" : "transport",
      );
    }
    if (!response.ok) {
      const category = response.status === 401 || response.status === 403 ? "authentication" : "transport";
      throw new CrewError(
        `Kimi web request returned HTTP ${response.status}`,
        category === "authentication" ? "KIMI_WEB_AUTHENTICATION_FAILED" : "KIMI_WEB_HTTP_ERROR",
        category,
      );
    }
    return envelope.data;
  }

  private ensureSocket(): Promise<KimiWebSocket> {
    if (this.socket) return Promise.resolve(this.socket);
    if (this.socketPromise) return this.socketPromise;
    const url = `${this.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:")}/api/v1/ws`;
    const socket = this.webSocketFactory(url, [`kimi-code.bearer.${this.token}`]);
    this.socketPromise = new Promise<KimiWebSocket>((resolve, reject) => {
      socket.onopen = () => {
        this.socket = socket;
        this.socketPromise = undefined;
        resolve(socket);
      };
      socket.onmessage = (event) => {
        if (typeof event.data !== "string") return;
        let frame: unknown;
        try {
          frame = JSON.parse(event.data);
        } catch {
          this.failSocket(new CrewError("Malformed Kimi WebSocket JSON", "KIMI_WEB_MALFORMED_RESPONSE", "validation"));
          return;
        }
        if (!isRecord(frame)) return;
        if (frame.type === "ping") {
          socket.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (frame.type === "response" && typeof frame.request_id === "string") {
          const command = this.commands.get(frame.request_id);
          if (!command) return;
          this.commands.delete(frame.request_id);
          if (frame.code === 0) command.resolve();
          else command.reject(new CrewError(
            `Kimi WebSocket command failed: ${String(frame.msg ?? frame.code)}`,
            "KIMI_WEB_WS_COMMAND_FAILED",
            "transport",
          ));
          return;
        }
        if (typeof frame.session_id === "string") this.sessions.get(frame.session_id)?.acceptFrame(frame);
      };
      socket.onerror = () => {
        const error = new CrewError("Kimi WebSocket transport error", "KIMI_WEB_TRANSPORT_ERROR", "transport");
        reject(error);
        this.failSocket(error);
      };
      socket.onclose = () => {
        if (!this.closed) {
          const error = new CrewError("Kimi WebSocket closed", "KIMI_WEB_TRANSPORT_ERROR", "transport");
          reject(error);
          this.failSocket(error);
        }
      };
    });
    return this.socketPromise;
  }

  private command(requestId: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.commands.set(requestId, { resolve, reject });
    });
  }

  private failSocket(error: Error): void {
    this.socket = undefined;
    this.socketPromise = undefined;
    this.subscriptions.clear();
    for (const command of this.commands.values()) command.reject(error);
    this.commands.clear();
    for (const session of this.sessions.values()) session.transportFailure(error);
  }
}

function readAcceptedPrompt(data: unknown, promptId: string): KimiWebAcceptedPrompt {
  if (!isRecord(data)
    || data.prompt_id !== promptId
    || typeof data.user_message_id !== "string"
    || !data.user_message_id
    || (data.status !== "running" && data.status !== "queued" && data.status !== "blocked" && data.status !== "failed")
    || !Array.isArray(data.content)
    || typeof data.created_at !== "string") {
    throw malformedResponse("accepted prompt has invalid prompt_id, user_message_id, status, content, or created_at");
  }
  return {
    prompt_id: promptId,
    user_message_id: data.user_message_id,
    status: data.status,
    content: data.content,
    created_at: data.created_at,
  };
}

function contentForWire(content: readonly WorkerContentBlock[]): unknown[] {
  if (!Array.isArray(content) || content.length === 0) {
    throw new CrewError("Prompt content must contain at least one content block", "KIMI_WEB_INVALID_PROMPT", "validation");
  }
  return content.map((block) => {
    if (block.type === "text") return { type: "text", text: block.text };
    if (block.type === "image") {
      return {
        type: "image",
        source: { kind: "base64", media_type: block.mimeType, data: block.data },
      };
    }
    if (block.text !== undefined) return { type: "text", text: block.text };
    throw new CrewError("Resource content requires text for the Kimi web API", "KIMI_WEB_INVALID_PROMPT", "validation");
  });
}

function defaultWebSocketFactory(url: string, protocols: readonly string[]): KimiWebSocket {
  if (typeof globalThis.WebSocket !== "function") {
    throw new CrewError("Node 22 global WebSocket is required", "KIMI_WEB_CONFIG_INVALID", "validation");
  }
  return new globalThis.WebSocket(url, [...protocols]) as unknown as KimiWebSocket;
}

function malformedResponse(detail: string): CrewError {
  return new CrewError(`Malformed Kimi web response: ${detail}`, "KIMI_WEB_MALFORMED_RESPONSE", "validation");
}

function promptIdConflict(promptId: string): CrewError {
  return new CrewError(`prompt_id ${promptId} was reused with a different request`, "KIMI_WEB_PROMPT_ID_CONFLICT", "conflict");
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
