import { spawn as spawnProcess } from "node:child_process";
import { CrewError } from "../errors.js";
import { redactSensitive } from "../evidence.js";
import { newId, now } from "../ids.js";
import type {
  WorkerContentBlock,
  WorkerOperationOptions,
  WorkerSession,
  WorkerSessionEvent,
  WorkerSessionListener,
  WorkerSteeringOutcome,
  WorkerSteeringResult,
  WorkerTurnResult,
} from "../worker-session.js";

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: string | number;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number;
  result?: unknown;
  error?: { code: number | string; message: string; data?: unknown };
}

export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

export interface KimiAcpTransport {
  send(message: JsonRpcMessage): void | Promise<void>;
  onMessage(listener: (message: JsonRpcMessage) => void): () => void;
  onError?(listener: (error: Error) => void): () => void;
  close?(): void | Promise<void>;
}

export interface KimiAcpProcess {
  stdin: { write(data: string): unknown; end?(): void };
  stdout: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  stderr?: { on(event: "data", listener: (chunk: Buffer | string) => void): unknown };
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: (code: number | null) => void): unknown;
  kill?(): void;
}

export type KimiAcpSpawn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: "pipe" },
) => KimiAcpProcess;

export type KimiPermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type KimiPermissionHandler = (
  request: Record<string, unknown>,
  session: KimiAcpSession,
) => KimiPermissionDecision | Promise<KimiPermissionDecision>;

export interface KimiAcpAdapterOptions {
  transport?: KimiAcpTransport;
  spawn?: KimiAcpSpawn;
  command?: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onPermission?: KimiPermissionHandler;
  idFactory?: (kind: "operation" | "permission") => string;
}

export interface KimiAcpSessionParams {
  cwd: string;
  mcpServers?: readonly unknown[];
}

export interface KimiAcpResumeParams extends KimiAcpSessionParams {
  sessionId: string;
}

class NdJsonProcessTransport implements KimiAcpTransport {
  private readonly listeners = new Set<(message: JsonRpcMessage) => void>();
  private readonly errorListeners = new Set<(error: Error) => void>();
  private buffered = "";
  private closed = false;
  private failure: Error | undefined;
  private stderr = "";

  constructor(private readonly process: KimiAcpProcess) {
    process.stdout.on("data", (chunk) => this.accept(chunk));
    process.stderr?.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk.toString()).slice(-4_000);
    });
    process.on("error", (error) => this.fail(error));
    process.on("close", (code) => {
      if (!this.closed) {
        const diagnostic = redactSensitive(this.stderr.trim()).slice(-2_000);
        this.fail(new CrewError(`kimi acp exited with code ${code ?? "unknown"}${diagnostic ? `: ${diagnostic}` : ""}`, "KIMI_ACP_EXIT", "worker_crash"));
      }
    });
  }

  send(message: JsonRpcMessage): void {
    if (this.failure) throw this.failure;
    if (this.closed) {
      throw new CrewError("The Kimi ACP transport is closed", "KIMI_ACP_CLOSED", "transport");
    }
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  onMessage(listener: (message: JsonRpcMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onError(listener: (error: Error) => void): () => void {
    this.errorListeners.add(listener);
    return () => this.errorListeners.delete(listener);
  }

  close(): void {
    this.closed = true;
    this.process.stdin.end?.();
  }

  private accept(chunk: Buffer | string): void {
    this.buffered += chunk.toString();
    for (;;) {
      const newline = this.buffered.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffered.slice(0, newline).trim();
      this.buffered = this.buffered.slice(newline + 1);
      if (line.length === 0) continue;
      try {
        const message = JSON.parse(line) as JsonRpcMessage;
        for (const listener of this.listeners) listener(message);
      } catch (error) {
        this.fail(new CrewError(
          `Invalid Kimi ACP NDJSON: ${error instanceof Error ? error.message : String(error)}`,
          "KIMI_ACP_MALFORMED_MESSAGE",
          "validation",
        ));
      }
    }
  }

  private fail(error: Error): void {
    this.failure ??= error;
    for (const listener of this.errorListeners) listener(this.failure);
  }
}

class JsonRpcConnection {
  private nextId = 0;
  private readonly pending = new Map<string | number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();

  constructor(
    private readonly transport: KimiAcpTransport,
    private readonly onNotification: (message: JsonRpcNotification) => void,
    private readonly onServerRequest: (message: JsonRpcRequest) => Promise<unknown>,
  ) {
    transport.onMessage((message) => this.accept(message));
    transport.onError?.((error) => this.failAll(error));
  }

  request(method: string, params: unknown): { id: string; promise: Promise<unknown>; discard: () => void } {
    const id = `kimi-crew-${++this.nextId}`;
    let resolve!: (value: unknown) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<unknown>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.pending.set(id, { resolve, reject });
    const message: JsonRpcRequest = { jsonrpc: "2.0", id, method, params };
    try {
      void Promise.resolve(this.transport.send(message)).catch((error: unknown) => {
        this.pending.delete(id);
        reject(asError(error));
      });
    } catch (error) {
      this.pending.delete(id);
      reject(asError(error));
    }
    return {
      id,
      promise,
      discard: () => {
        this.pending.delete(id);
      },
    };
  }

  async notify(method: string, params: unknown): Promise<void> {
    await this.transport.send({ jsonrpc: "2.0", method, params });
  }

  discard(id: string): void {
    this.pending.delete(id);
  }

  async close(): Promise<void> {
    const error = new CrewError("Kimi ACP connection closed", "KIMI_ACP_CLOSED", "transport");
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    await this.transport.close?.();
  }

  private accept(message: JsonRpcMessage): void {
    if (!isRecord(message) || message.jsonrpc !== "2.0") return;
    if (typeof message.method === "string") {
      if ("id" in message && (typeof message.id === "string" || typeof message.id === "number")) {
        void this.answer(message as JsonRpcRequest);
      } else {
        this.onNotification(message as JsonRpcNotification);
      }
      return;
    }
    if (!("id" in message) || (typeof message.id !== "string" && typeof message.id !== "number")) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    if (message.error) {
      const rpcError = message.error;
      if (isRecord(rpcError)
        && (typeof rpcError.code === "string" || typeof rpcError.code === "number")
        && typeof rpcError.message === "string") {
        pending.reject(new KimiAcpRpcError({
          code: rpcError.code,
          message: rpcError.message,
          ...("data" in rpcError ? { data: rpcError.data } : {}),
        }));
      } else {
        pending.reject(new CrewError("Kimi ACP returned a malformed error", "KIMI_ACP_MALFORMED_RESPONSE", "validation"));
      }
    } else {
      pending.resolve(message.result);
    }
  }

  private async answer(message: JsonRpcRequest): Promise<void> {
    try {
      const result = await this.onServerRequest(message);
      await this.transport.send({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      await this.transport.send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

export class KimiAcpRpcError extends CrewError {
  readonly rpcCode: number | string;
  readonly data?: unknown;

  constructor(error: { code: number | string; message: string; data?: unknown }) {
    super(`Kimi ACP request failed: ${error.message}`, "KIMI_ACP_RPC_ERROR", "transport");
    this.name = "KimiAcpRpcError";
    this.rpcCode = error.code;
    if ("data" in error) this.data = error.data;
  }
}

interface PromptTurn {
  operationId: string;
  content: readonly WorkerContentBlock[];
  promise: Promise<WorkerTurnResult>;
  resolve: (result: WorkerTurnResult) => void;
  reject: (error: Error) => void;
  settled: boolean;
  requestId?: string;
  requestPromise?: Promise<unknown>;
  redirecting?: boolean;
}

interface DeferredSteering {
  operationId: string;
  content: readonly WorkerContentBlock[];
  resolve: (result: WorkerSteeringResult) => void;
  reject: (error: Error) => void;
}

export class KimiAcpSession implements WorkerSession {
  private readonly listeners = new Set<WorkerSessionListener>();
  private readonly activeTools = new Set<string>();
  private readonly queue: PromptTurn[] = [];
  private readonly deferredSteering: DeferredSteering[] = [];
  private readonly redirections = new Map<string, string>();
  private current: PromptTurn | undefined;
  private lastOperationId?: string;
  private closed = false;
  private busyWaiting = false;

  constructor(
    readonly sessionId: string,
    private readonly owner: KimiAcpAdapter,
  ) {}

  get steeringSupported(): boolean {
    return this.owner.steeringSupported;
  }

  subscribe(listener: WorkerSessionListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  prompt(content: readonly WorkerContentBlock[], options: WorkerOperationOptions = {}): Promise<WorkerTurnResult> {
    this.assertOpen();
    assertContent(content);
    const operationId = options.operationId ?? this.owner.nextOperationId();
    let resolve!: (result: WorkerTurnResult) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<WorkerTurnResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const turn: PromptTurn = { operationId, content, promise, resolve, reject, settled: false };
    if (this.current || this.busyWaiting || this.queue.length > 0) {
      this.queue.push(turn);
      this.operation(operationId, "prompt", "QUEUED", `position=${this.queue.length}`);
    } else {
      this.start(turn);
    }
    return promise;
  }

  steer(content: readonly WorkerContentBlock[], options: WorkerOperationOptions = {}): Promise<WorkerSteeringResult> {
    this.assertOpen();
    assertContent(content);
    const operationId = options.operationId ?? this.owner.nextOperationId();
    if (this.activeTools.size > 0) {
      this.operation(operationId, "steer", "DEFERRED", "mid_tool");
      return new Promise<WorkerSteeringResult>((resolve, reject) => {
        this.deferredSteering.push({ operationId, content, resolve, reject });
      });
    }
    this.operation(operationId, "steer", "SUBMITTED");
    return this.submitSteering(operationId, content);
  }

  async cancel(options: WorkerOperationOptions = {}): Promise<void> {
    this.assertOpen();
    const operationId = options.operationId ?? this.owner.nextOperationId();
    this.operation(operationId, "cancel", "SUBMITTED");
    await this.owner.connection.notify("session/cancel", { sessionId: this.sessionId });
    this.operation(operationId, "cancel", "COMPLETED", "notification sent");
    const current = this.current;
    if (current) {
      if (current.requestId) this.owner.connection.discard(current.requestId);
      this.settle(current, { operationId: current.operationId, status: "CANCELLED" });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const operationId = this.owner.nextOperationId();
    this.operation(operationId, "close", "SUBMITTED");
    if (this.current?.requestId) this.owner.connection.discard(this.current.requestId);
    if (this.current) this.settle(this.current, { operationId: this.current.operationId, status: "CANCELLED" });
    while (this.queue.length > 0) {
      const turn = this.queue.shift()!;
      turn.settled = true;
      turn.resolve({ operationId: turn.operationId, status: "CANCELLED" });
      this.operation(turn.operationId, "prompt", "CANCELLED", "session closed");
    }
    for (const steering of this.deferredSteering.splice(0)) {
      const error = new CrewError("Session closed before deferred steering could run", "KIMI_ACP_SESSION_CLOSED", "transport");
      steering.reject(error);
      this.operation(steering.operationId, "steer", "FAILED", error.message);
    }
    await this.owner.connection.request("session/close", { sessionId: this.sessionId }).promise;
    this.owner.forgetSession(this.sessionId);
    this.operation(operationId, "close", "COMPLETED");
  }

  /** @internal */
  acceptUpdate(update: Record<string, unknown>): void {
    this.trackTool(update);
    const operationId = this.current?.operationId ?? this.lastOperationId;
    this.emit({
      type: "update",
      sessionId: this.sessionId,
      update,
      at: now(),
      ...(operationId ? { operationId } : {}),
    });
    if (operationId && !(this.busyWaiting && isTurnEndUpdate(update))) {
      this.observeRedirection(operationId, "Native update observed after same-session redirection");
    }
    if (this.busyWaiting && isTurnEndUpdate(update)) {
      this.busyWaiting = false;
      this.startNext();
    }
  }

  /** @internal */
  async permission(request: Record<string, unknown>): Promise<{ outcome: KimiPermissionDecision }> {
    const operationId = this.owner.nextPermissionId();
    this.emit({ type: "permission", sessionId: this.sessionId, operationId, request, at: now() });
    const decision = this.owner.onPermission
      ? await this.owner.onPermission(request, this)
      : { outcome: "cancelled" as const };
    return { outcome: decision };
  }

  private start(turn: PromptTurn): void {
    this.current = turn;
    this.lastOperationId = turn.operationId;
    this.operation(turn.operationId, "prompt", "SUBMITTED");
    const request = this.owner.connection.request("session/prompt", {
      sessionId: this.sessionId,
      prompt: contentForWire(turn.content),
    });
    turn.requestId = request.id;
    turn.requestPromise = request.promise;
    void request.promise.then(
      (result) => {
        if (turn.settled || turn.redirecting) return;
        try {
          const record = requireRecord(result, "session/prompt result");
          const stopReason = typeof record.stopReason === "string" ? record.stopReason : undefined;
          this.settle(turn, {
            operationId: turn.operationId,
            status: stopReason === "cancelled" ? "CANCELLED" : "COMPLETED",
            ...(stopReason ? { stopReason } : {}),
          });
        } catch (error) {
          this.fail(turn, error);
        }
      },
      (error: unknown) => {
        if (turn.settled || turn.redirecting) return;
        if (isAgentBusy(error)) {
          this.current = undefined;
          this.busyWaiting = true;
          this.queue.unshift(turn);
          this.operation(turn.operationId, "prompt", "QUEUED", "turn.agent_busy");
          return;
        }
        this.fail(turn, error);
      },
    );
  }

  private fail(turn: PromptTurn, error: unknown): void {
    if (turn.settled) return;
    const failure = asError(error);
    turn.settled = true;
    this.current = undefined;
    this.operation(turn.operationId, "prompt", "FAILED", failure.message);
    const steeringOperationId = this.redirections.get(turn.operationId);
    if (steeringOperationId) this.operation(steeringOperationId, "steer", "FAILED", failure.message);
    this.redirections.delete(turn.operationId);
    turn.reject(failure);
    this.flushDeferredSteering();
    this.startNext();
  }

  private settle(turn: PromptTurn, result: WorkerTurnResult): void {
    if (turn.settled) return;
    turn.settled = true;
    if (this.current === turn) this.current = undefined;
    this.lastOperationId = turn.operationId;
    if (result.status === "COMPLETED") this.observeRedirection(turn.operationId, "Redirected turn completed in the same session");
    turn.resolve(result);
    this.operation(turn.operationId, "prompt", result.status);
    this.flushDeferredSteering();
    this.startNext();
  }

  private startNext(): void {
    if (this.closed || this.current || this.busyWaiting) return;
    const next = this.queue.shift();
    if (next) this.start(next);
  }

  private submitSteering(
    operationId: string,
    content: readonly WorkerContentBlock[],
  ): Promise<WorkerSteeringResult> {
    return this.steeringSupported ? this.runSteering(operationId, content) : this.redirectCurrent(operationId, content);
  }

  private async redirectCurrent(
    operationId: string,
    content: readonly WorkerContentBlock[],
  ): Promise<WorkerSteeringResult> {
    const turn = this.current;
    if (!turn) {
      const result: WorkerSteeringResult = { operationId, status: "DEFERRED", reason: "unsupported" };
      this.operation(operationId, "steer", "DEFERRED", "steering unsupported and no active generation to redirect");
      return result;
    }
    turn.redirecting = true;
    try {
      await this.owner.connection.notify("session/cancel", { sessionId: this.sessionId });
      if (turn.requestPromise) {
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            turn.requestPromise.catch(() => undefined),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(() => reject(new CrewError("Cancelled Kimi turn did not settle before redirection", "KIMI_ACP_REDIRECT_TIMEOUT", "timeout")), 10_000);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } catch (error) {
      turn.redirecting = false;
      this.operation(operationId, "steer", "FAILED", error instanceof Error ? error.message : String(error));
      throw error;
    }
    turn.redirecting = false;
    turn.content = [
      ...turn.content,
      {
        type: "text",
        text: "\n\nLive correction received. Preserve valid edits and tool results, incorporate the following instruction, then complete the original assignment and required structured result:",
      },
      ...content,
    ];
    this.operation(operationId, "steer", "PROMPTED", "cancel_continue");
    const previous = this.redirections.get(turn.operationId);
    if (previous && previous !== operationId) {
      this.operation(previous, "steer", "DEFERRED", `superseded_by:${operationId}`);
    }
    this.start(turn);
    this.redirections.set(turn.operationId, operationId);
    return {
      operationId,
      status: "PROMPTED",
      outcome: "promptRequired",
      reason: "promptRequired",
    };
  }

  private observeRedirection(promptOperationId: string, detail: string): void {
    const steeringOperationId = this.redirections.get(promptOperationId);
    if (!steeringOperationId) return;
    this.redirections.delete(promptOperationId);
    this.emit({
      type: "update",
      sessionId: this.sessionId,
      operationId: steeringOperationId,
      update: { sessionUpdate: "crew_steering_observed", detail },
      at: now(),
    });
  }

  private async runSteering(
    operationId: string,
    content: readonly WorkerContentBlock[],
  ): Promise<WorkerSteeringResult> {
    try {
      const request = this.owner.connection.request("_session/steering", {
        sessionId: this.sessionId,
        prompt: contentForWire(content),
      });
      const result = requireRecord(await request.promise, "_session/steering result");
      const outcome = steeringOutcome(result);
      if (outcome === "injected") {
        this.operation(operationId, "steer", "INJECTED", outcome);
        return { operationId, status: "INJECTED", outcome };
      }
      this.operation(operationId, "steer", "DEFERRED", outcome);
      const turn = await this.prompt(content, { operationId });
      this.operation(operationId, "steer", "PROMPTED", outcome);
      return { operationId, status: "PROMPTED", outcome, reason: outcome, turn };
    } catch (error) {
      const failure = asError(error);
      this.operation(operationId, "steer", "FAILED", failure.message);
      throw failure;
    }
  }

  private flushDeferredSteering(): void {
    if (this.activeTools.size > 0 || this.deferredSteering.length === 0 || this.closed) return;
    for (const steering of this.deferredSteering.splice(0)) {
      this.operation(steering.operationId, "steer", "SUBMITTED", "tool returned");
      void this.submitSteering(steering.operationId, steering.content).then(steering.resolve, steering.reject);
    }
  }

  private trackTool(update: Record<string, unknown>): void {
    const kind = update.sessionUpdate;
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
    if (!id) return;
    const status = update.status;
    if (status === "completed" || status === "failed" || status === "cancelled") {
      this.activeTools.delete(id);
    } else {
      this.activeTools.add(id);
    }
    this.flushDeferredSteering();
  }

  private operation(
    operationId: string,
    kind: "prompt" | "steer" | "cancel" | "close",
    status: "QUEUED" | "SUBMITTED" | "COMPLETED" | "CANCELLED" | "FAILED" | "DEFERRED" | "INJECTED" | "PROMPTED",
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
      throw new CrewError("The Kimi ACP session is closed", "KIMI_ACP_SESSION_CLOSED", "transport");
    }
  }
}

export class KimiAcpAdapter {
  readonly connection: JsonRpcConnection;
  readonly onPermission?: KimiPermissionHandler;
  private readonly sessions = new Map<string, KimiAcpSession>();
  private initialization: Promise<void> | undefined;
  private supported = false;
  private readonly idFactory: (kind: "operation" | "permission") => string;

  constructor(options: KimiAcpAdapterOptions = {}) {
    if (options.onPermission) this.onPermission = options.onPermission;
    this.idFactory = options.idFactory ?? ((kind) => newId(kind === "operation" ? "op" : "permission"));
    const transport = options.transport ?? new NdJsonProcessTransport((options.spawn ?? defaultSpawn)(
      options.command ?? "kimi",
      options.args ?? ["acp"],
      {
        stdio: "pipe",
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.env ? { env: options.env } : {}),
      },
    ));
    this.connection = new JsonRpcConnection(
      transport,
      (message) => this.acceptNotification(message),
      (message) => this.acceptServerRequest(message),
    );
  }

  get steeringSupported(): boolean {
    return this.supported;
  }

  nextOperationId(): string {
    return this.idFactory("operation");
  }

  nextPermissionId(): string {
    return this.idFactory("permission");
  }

  async initialize(): Promise<void> {
    if (!this.initialization) {
      this.initialization = (async () => {
        const result = requireRecord(
          await this.connection.request("initialize", {
            protocolVersion: 1,
            clientCapabilities: {
              fs: { readTextFile: false, writeTextFile: false },
              terminal: false,
            },
          }).promise,
          "initialize result",
        );
        const meta = isRecord(result._meta) ? result._meta : undefined;
        const steering = meta && isRecord(meta.steering) ? meta.steering : undefined;
        this.supported = steering?.supported === true;
      })().catch((error: unknown) => {
        this.initialization = undefined;
        throw error;
      });
    }
    await this.initialization;
  }

  async newSession(params: KimiAcpSessionParams): Promise<KimiAcpSession> {
    await this.initialize();
    const result = requireRecord(await this.connection.request("session/new", {
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    }).promise, "session/new result");
    if (typeof result.sessionId !== "string" || result.sessionId.length === 0) {
      throw new CrewError("session/new did not return a sessionId", "KIMI_ACP_MALFORMED_RESPONSE", "validation");
    }
    return this.rememberSession(result.sessionId);
  }

  async createSession(params: KimiAcpSessionParams): Promise<KimiAcpSession> {
    return this.newSession(params);
  }

  async resumeSession(params: KimiAcpResumeParams): Promise<KimiAcpSession> {
    await this.initialize();
    const result = await this.connection.request("session/resume", {
      sessionId: params.sessionId,
      cwd: params.cwd,
      mcpServers: params.mcpServers ?? [],
    }).promise;
    if (result !== undefined && result !== null && !isRecord(result)) {
      throw new CrewError("session/resume returned a malformed result", "KIMI_ACP_MALFORMED_RESPONSE", "validation");
    }
    return this.rememberSession(params.sessionId);
  }

  forgetSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  async close(): Promise<void> {
    await Promise.allSettled([...this.sessions.values()].map((session) => session.close()));
    this.sessions.clear();
    await this.connection.close();
  }

  private rememberSession(sessionId: string): KimiAcpSession {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const session = new KimiAcpSession(sessionId, this);
    this.sessions.set(sessionId, session);
    return session;
  }

  private acceptNotification(message: JsonRpcNotification): void {
    if (message.method !== "session/update") return;
    const params = isRecord(message.params) ? message.params : undefined;
    if (!params || typeof params.sessionId !== "string" || !isRecord(params.update)) return;
    this.sessions.get(params.sessionId)?.acceptUpdate(params.update);
  }

  private async acceptServerRequest(message: JsonRpcRequest): Promise<unknown> {
    if (message.method !== "session/request_permission" && message.method !== "request_permission") {
      throw new CrewError(`Unsupported Kimi ACP server request: ${message.method}`, "KIMI_ACP_METHOD_NOT_FOUND", "validation");
    }
    const params = requireRecord(message.params, "request_permission params");
    if (typeof params.sessionId !== "string") {
      throw new CrewError("request_permission is missing sessionId", "KIMI_ACP_MALFORMED_REQUEST", "validation");
    }
    const session = this.sessions.get(params.sessionId);
    if (!session) {
      throw new CrewError("request_permission refers to an unknown session", "KIMI_ACP_UNKNOWN_SESSION", "validation");
    }
    return session.permission(params);
  }
}

function defaultSpawn(command: string, args: readonly string[], options: {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio: "pipe";
}): KimiAcpProcess {
  return spawnProcess(command, [...args], options) as unknown as KimiAcpProcess;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new CrewError(`${name} must be a JSON object`, "KIMI_ACP_MALFORMED_RESPONSE", "validation");
  }
  return value;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function assertContent(content: readonly WorkerContentBlock[]): void {
  if (!Array.isArray(content) || content.length === 0) {
    throw new CrewError("Prompt content must contain at least one content block", "KIMI_ACP_INVALID_PROMPT", "validation");
  }
  for (const block of content) {
    if (!isRecord(block) || typeof block.type !== "string") {
      throw new CrewError("Prompt contains an invalid content block", "KIMI_ACP_INVALID_PROMPT", "validation");
    }
  }
}

function contentForWire(content: readonly WorkerContentBlock[]): WorkerContentBlock[] {
  return content.map((block) => {
    if (block.type === "resource") {
      const result: { type: "resource"; uri: string; mimeType?: string; text?: string } = {
        type: block.type,
        uri: block.uri,
      };
      if (block.mimeType !== undefined) result.mimeType = block.mimeType;
      if (block.text !== undefined) result.text = block.text;
      return result;
    }
    return { ...block };
  });
}

function isAgentBusy(error: unknown): boolean {
  if (!(error instanceof KimiAcpRpcError)) return false;
  if (error.rpcCode === "turn.agent_busy") return true;
  if (!isRecord(error.data)) return false;
  return error.data.code === "turn.agent_busy" || error.data.error === "turn.agent_busy";
}

function steeringOutcome(result: Record<string, unknown>): WorkerSteeringOutcome {
  const candidate = result.outcome ?? result.status ?? result.result;
  if (candidate === "injected" || candidate === "promptRequired" || candidate === "noRunningTurn") return candidate;
  if (candidate === "prompt_required") return "promptRequired";
  if (candidate === "no_running_turn") return "noRunningTurn";
  throw new CrewError("_session/steering returned an unknown outcome", "KIMI_ACP_MALFORMED_RESPONSE", "validation");
}

function isTurnEndUpdate(update: Record<string, unknown>): boolean {
  return update.sessionUpdate === "turn_end"
    || update.sessionUpdate === "turn_complete"
    || update.sessionUpdate === "turn_completed";
}
