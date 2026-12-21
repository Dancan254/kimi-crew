import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from "node:http";
import { createCommandCenterHandler, type CommandCenterOptions } from "./command-center.js";
import { answerConversationQuery, classifyConversationQuery } from "./conversation.js";
import {
  type Approval,
  type CompletionReport,
  type Evidence,
  type RepositoryScope,
  type SteeringEvent,
  type SteeringIntent,
  type Task,
  type TaskOrigin,
  type TaskTransition,
  type WorkerSnapshot,
} from "./contracts.js";
import { ConflictError, CrewError, PolicyError, ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";
import type { VoiceProviderConfiguration } from "./voice-contracts.js";
import type { VoiceCoordinator } from "./voice-coordinator.js";
import type { VoiceStore } from "./voice-store.js";
import type { VoiceTokenService } from "./voice-token.js";
import type { WebSocketVoiceService } from "./voice-websocket.js";

export type ControlOrigin = "command_center" | "voice" | "telegram";

export interface CreateTaskCommand {
  objective: string;
  repository: RepositoryScope;
  idempotencyKey: string;
  origin: TaskOrigin;
  correlationId?: string;
}

export interface SteerTaskCommand {
  taskId: string;
  intent: SteeringIntent;
  instruction: string;
  clientKey: string;
  actor: string;
  origin: ControlOrigin;
}

export interface ApprovalFilter {
  taskId?: string;
  status?: Approval["status"];
}

export type ApprovalDecision = "APPROVED" | "REJECTED";

export interface DecideApprovalCommand {
  approvalId: string;
  decision: ApprovalDecision;
  actor: string;
  origin: ControlOrigin;
  note?: string;
}

export interface CrewControlEvent {
  id?: string;
  type: string;
  taskId?: string;
  data?: unknown;
  at?: string;
}

export interface TaskDetails {
  task: Task;
  transitions: TaskTransition[];
  steering: SteeringEvent[];
  approvals: Approval[];
  evidence: Evidence[];
  workers: WorkerSnapshot[];
  completionReport?: CompletionReport;
}

export interface CrewControl {
  listRepositories?(): readonly RepositoryScope[];
  createTask(command: CreateTaskCommand): Promise<Task>;
  listTasks(): Promise<readonly Task[]>;
  getTask(taskId: string): Promise<Task | undefined>;
  getTaskDetails?(taskId: string): Promise<TaskDetails | undefined>;
  listWorkers?(): Promise<readonly WorkerSnapshot[]>;
  steerTask(command: SteerTaskCommand): Promise<SteeringEvent>;
  listApprovals(filter: ApprovalFilter): Promise<readonly Approval[]>;
  decideApproval(command: DecideApprovalCommand): Promise<Approval | undefined>;
  getCompletionReport?(taskId: string): Promise<CompletionReport | undefined>;
  subscribe?(listener: (event: CrewControlEvent) => void): () => void;
}

export interface VoiceApiOptions {
  wsUrl: string;
  tokens: VoiceTokenService;
  coordinator: VoiceCoordinator;
  store: VoiceStore;
  roomPrefix?: string;
  provider?: VoiceProviderConfiguration;
}

export interface ControlApiOptions {
  control: CrewControl;
  token: string;
  voiceToken?: string;
  commandCenter?: boolean | CommandCenterOptions;
  voice?: VoiceApiOptions;
  webSocketVoice?: WebSocketVoiceService;
  host?: string;
  port?: number;
  actor?: string;
  voiceActor?: string;
  maxJsonBytes?: number;
  heartbeatMs?: number;
}

interface Principal {
  actor: string;
  origin: "command_center" | "voice";
}

interface IdempotentEntry {
  hash: string;
  pending: Promise<Task>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly title: string,
    message: string,
    readonly code: string,
  ) {
    super(message);
  }
}

const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
const PROBLEM_CONTENT_TYPE = "application/problem+json; charset=utf-8";
const DEFAULT_MAX_JSON_BYTES = 64 * 1024;

export class ControlApiServer {
  readonly server: Server;
  readonly host: string;
  readonly port: number;

  private readonly streams = new Set<ServerResponse>();
  private readonly idempotentTasks = new Map<string, IdempotentEntry>();
  private readonly generatedVoiceEndpoints = new Map<string, string>();
  private readonly commandCenterHandler: RequestListener | undefined;
  private listening: Promise<void> | undefined;

  constructor(private readonly options: ControlApiOptions) {
    if (!options.token) {
      throw new ValidationError("A bearer token is required");
    }
    this.host = options.host ?? "127.0.0.1";
    this.port = options.port ?? 0;
    this.commandCenterHandler = options.commandCenter === false
      ? undefined
      : createCommandCenterHandler(typeof options.commandCenter === "object" ? options.commandCenter : {});
    this.server = createServer((request, response) => {
      void this.handle(request, response);
    });
    this.options.webSocketVoice?.attach(this.server);
  }

  async listen(): Promise<this> {
    if (this.server.listening) {
      return this;
    }
    if (!this.listening) {
      this.listening = new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          this.server.off("listening", onListening);
          this.listening = undefined;
          reject(error);
        };
        const onListening = () => {
          this.server.off("error", onError);
          resolve();
        };
        this.server.once("error", onError);
        this.server.once("listening", onListening);
        this.server.listen(this.port, this.host);
      });
    }
    await this.listening;
    return this;
  }

  get url(): string {
    const address = this.server.address();
    if (!address || typeof address === "string") {
      throw new Error("Control API is not listening");
    }
    return `http://${this.host}:${address.port}`;
  }

  async close(): Promise<void> {
    for (const response of this.streams) {
      response.end();
    }
    this.streams.clear();
    await this.options.webSocketVoice?.close();
    if (!this.server.listening) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      this.server.close((error) => error ? reject(error) : resolve());
    });
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      const rawPath = (request.url ?? "/").split("?", 1)[0] ?? "/";
      if (this.commandCenterHandler && isCommandCenterPath(rawPath)) {
        this.commandCenterHandler(request, response);
        return;
      }
      const principal = this.authenticate(request);
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/v1/repositories" && request.method === "GET") {
        requireCommandCenter(principal);
        sendJson(response, 200, { repositories: this.options.control.listRepositories?.() ?? [] });
        return;
      }

      if (pathname === "/v1/voice/session" && request.method === "POST") {
        requireCommandCenter(principal);
        if (this.options.voice === undefined && this.options.webSocketVoice === undefined) {
          requireVoice(undefined);
        }
        const body = await this.readOptionalObject(request);
        const taskId = body.taskId === undefined ? undefined : requiredString(body.taskId, "taskId");
        if (taskId && !await this.options.control.getTask(taskId)) {
          throw new HttpError(404, "Not Found", "Task not found", "NOT_FOUND");
        }
        if (this.options.webSocketVoice !== undefined) {
          const webSocket = this.options.webSocketVoice;
          const minted = webSocket.tickets.issue(principal.actor, taskId);
          sendJson(response, 200, {
            transport: "websocket",
            wsUrl: webSocket.provider.websocketUrl,
            ticket: minted.ticket,
            sessionId: minted.sessionId,
            expiresAt: minted.expiresAt,
            identity: principal.actor,
            turnDetection: webSocket.provider.turnDetection,
            sttProvider: webSocket.provider.sttProvider,
            sttModel: webSocket.provider.sttModel,
            ...(webSocket.provider.ttsProvider === undefined ? {} : { ttsProvider: webSocket.provider.ttsProvider }),
            ...(webSocket.provider.ttsModel === undefined ? {} : { ttsModel: webSocket.provider.ttsModel }),
            ...(taskId === undefined ? {} : { taskId }),
          });
          return;
        }
        const voice = requireVoice(this.options.voice);
        const roomPrefix = voice.roomPrefix ?? "kimi-crew-";
        const roomName = `${roomPrefix}${randomUUID()}`;
        const identity = `voice-${randomUUID()}`;
        const minted = await voice.tokens.createToken({
          roomName,
          userIdentity: identity,
          actor: principal.actor,
          ...(taskId === undefined ? {} : { taskId }),
        });
        const provider = voice.provider ?? defaultVoiceProvider(voice.wsUrl);
        sendJson(response, 200, {
          transport: "livekit",
          wsUrl: voice.wsUrl,
          token: minted.token,
          roomName,
          identity,
          turnDetection: provider.turnDetection,
          sttProvider: provider.sttProvider,
          sttModel: provider.sttModel,
          ...(provider.ttsProvider === undefined ? {} : { ttsProvider: provider.ttsProvider }),
          ...(provider.ttsModel === undefined ? {} : { ttsModel: provider.ttsModel }),
          ...(taskId === undefined ? {} : { taskId }),
        });
        return;
      }

      if (pathname === "/v1/voice/latency" && request.method === "GET") {
        requireCommandCenter(principal);
        const webSocket = this.options.webSocketVoice;
        const voice = webSocket === undefined ? requireVoice(this.options.voice) : undefined;
        if (voice === undefined && webSocket === undefined) {
          requireVoice(undefined);
        }
        const network = url.searchParams.get("network")?.trim() || undefined;
        const provider = webSocket?.provider ?? (voice!.provider ?? defaultVoiceProvider(voice!.wsUrl));
        const store = webSocket?.store ?? voice!.store;
        const report = network === undefined
          ? store.latencyReport(provider)
          : store.latencyReport(provider, network);
        sendJson(response, 200, report);
        return;
      }

      if (pathname === "/v1/voice/transcripts" && request.method === "POST") {
        const webSocket = this.options.webSocketVoice;
        const voice = webSocket === undefined ? requireVoice(this.options.voice) : undefined;
        if (voice === undefined && webSocket === undefined) {
          requireVoice(undefined);
        }
        const coordinator = webSocket?.coordinator ?? voice!.coordinator;
        const provider = webSocket?.provider ?? (voice!.provider ?? defaultVoiceProvider(voice!.wsUrl));
        const body = await this.readObject(request);
        const utteranceId = requiredString(body.utteranceId, "utteranceId");
        const taskId = body.taskId === undefined ? undefined : requiredString(body.taskId, "taskId");
        const suppliedEndpoint = body.endpointAt === undefined
          ? undefined
          : requiredString(body.endpointAt, "endpointAt");
        const acknowledgment = await coordinator.submitFinalTranscript({
          utteranceId,
          transcript: requiredString(body.transcript, "transcript"),
          actor: principal.actor,
          endpointAt: suppliedEndpoint ?? this.generatedVoiceEndpoint(utteranceId),
          ...(taskId === undefined ? {} : { taskId }),
          ...(body.speechStartedAt === undefined
            ? {}
            : { speechStartedAt: requiredString(body.speechStartedAt, "speechStartedAt") }),
          ...(body.transcriptionStartedAt === undefined
            ? {}
            : { transcriptionStartedAt: requiredString(body.transcriptionStartedAt, "transcriptionStartedAt") }),
          provider,
        });
        sendJson(response, 202, acknowledgment);
        return;
      }

      if (pathname === "/v1/conversation" && request.method === "POST") {
        requireCommandCenter(principal);
        const body = await this.readObject(request);
        const message = requiredString(body.message, "message");
        const taskId = body.taskId === undefined ? undefined : requiredString(body.taskId, "taskId");
        const query = classifyConversationQuery(message, taskId);
        if (!query) {
          sendJson(response, 200, { handled: false });
          return;
        }
        const text = await answerConversationQuery(this.options.control, query, taskId);
        sendJson(response, 200, { handled: true, query, text });
        return;
      }

      if (pathname === "/v1/tasks" && request.method === "POST") {
        if (principal.origin === "voice") {
          throw new PolicyError("Voice credentials cannot create tasks through this route");
        }
        const body = await this.readObject(request);
        const key = requiredHeader(request, "idempotency-key");
        const objective = requiredString(body.objective, "objective");
        const repository = parseRepository(body.repository);
        const requestHash = stableHash({ objective, repository, correlationId: body.correlationId });
        const existing = this.idempotentTasks.get(key);
        if (existing) {
          if (existing.hash !== requestHash) {
            throw new ConflictError("Idempotency key was already used for a different task");
          }
          const task = await existing.pending;
          sendJson(response, 201, { task }, { "Idempotent-Replay": "true" });
          return;
        }

        const command: CreateTaskCommand = {
          objective,
          repository,
          idempotencyKey: key,
          origin: {
            interface: "command_center",
            actor: principal.actor,
          },
        };
        if (body.correlationId !== undefined) {
          command.correlationId = requiredString(body.correlationId, "correlationId");
        }
        const pending = this.options.control.createTask(command);
        this.idempotentTasks.set(key, { hash: requestHash, pending });
        try {
          const task = await pending;
          sendJson(response, 201, { task });
        } catch (error) {
          if (this.idempotentTasks.get(key)?.pending === pending) {
            this.idempotentTasks.delete(key);
          }
          throw error;
        }
        return;
      }

      if (pathname === "/v1/tasks" && request.method === "GET") {
        requireCommandCenter(principal);
        const tasks = await this.options.control.listTasks();
        sendJson(response, 200, { tasks });
        return;
      }

      if (pathname === "/v1/workers" && request.method === "GET") {
        requireCommandCenter(principal);
        const workers = await this.options.control.listWorkers?.() ?? [];
        sendJson(response, 200, { workers });
        return;
      }

      const taskMatch = /^\/v1\/tasks\/([^/]+)$/.exec(pathname);
      if (taskMatch) {
        requireCommandCenter(principal);
        if (request.method !== "GET") {
          throw new HttpError(405, "Method Not Allowed", "Use GET for this resource", "METHOD_NOT_ALLOWED");
        }
        const taskId = decodePathPart(taskMatch[1]!);
        const details = await (this.options.control.getTaskDetails?.(taskId) ?? this.options.control.getTask(taskId));
        if (!details) {
          throw new HttpError(404, "Not Found", "Task not found", "NOT_FOUND");
        }
        sendJson(response, 200, "task" in details ? details : { task: details });
        return;
      }

      const steeringMatch = /^\/v1\/tasks\/([^/]+)\/steering$/.exec(pathname);
      if (steeringMatch) {
        if (request.method !== "POST") {
          throw new HttpError(405, "Method Not Allowed", "Use POST for steering", "METHOD_NOT_ALLOWED");
        }
        const taskId = decodePathPart(steeringMatch[1]!);
        const body = await this.readObject(request);
        const intent = parseIntent(body.intent);
        const instruction = body.instruction === undefined
          ? defaultInstruction(intent)
          : requiredString(body.instruction, "instruction");
        const suppliedKey = request.headers["idempotency-key"];
        const clientKey = typeof suppliedKey === "string" && suppliedKey.trim()
          ? suppliedKey.trim()
          : randomUUID();
        const steering = await this.options.control.steerTask({
          taskId,
          intent,
          instruction,
          clientKey,
          actor: principal.actor,
          origin: principal.origin,
        });
        sendJson(response, 202, { steering });
        return;
      }

      if (pathname === "/v1/approvals" && request.method === "GET") {
        requireCommandCenter(principal);
        const filter: ApprovalFilter = {};
        const taskId = url.searchParams.get("taskId");
        const status = url.searchParams.get("status");
        if (taskId) {
          filter.taskId = taskId;
        }
        if (status) {
          filter.status = parseApprovalStatus(status);
        }
        const approvals = await this.options.control.listApprovals(filter);
        sendJson(response, 200, { approvals });
        return;
      }

      const approvalMatch = /^\/v1\/approvals\/([^/]+)\/decision$/.exec(pathname);
      if (approvalMatch) {
        requireCommandCenter(principal);
        if (request.method !== "POST") {
          throw new HttpError(405, "Method Not Allowed", "Use POST for approval decisions", "METHOD_NOT_ALLOWED");
        }
        const body = await this.readObject(request);
        const decision = parseDecision(body.decision);
        const command: DecideApprovalCommand = {
          approvalId: decodePathPart(approvalMatch[1]!),
          decision,
          actor: principal.actor,
          origin: principal.origin,
        };
        if (body.note !== undefined) {
          command.note = requiredString(body.note, "note");
        }
        const approval = await this.options.control.decideApproval(command);
        if (!approval) {
          throw new HttpError(404, "Not Found", "Approval not found", "NOT_FOUND");
        }
        sendJson(response, 200, { approval });
        return;
      }

      if (pathname === "/v1/events" && request.method === "GET") {
        requireCommandCenter(principal);
        this.openEventStream(request, response);
        return;
      }

      throw new HttpError(404, "Not Found", "Route not found", "NOT_FOUND");
    } catch (error) {
      if (!response.headersSent) {
        sendProblem(request, response, error);
      } else if (!response.writableEnded) {
        response.end();
      }
    }
  }

  private authenticate(request: IncomingMessage): Principal {
    const header = request.headers.authorization;
    const match = typeof header === "string" ? /^Bearer ([^\s]+)$/i.exec(header) : null;
    if (!match) {
      throw new HttpError(401, "Unauthorized", "A bearer token is required", "UNAUTHORIZED");
    }
    const supplied = match[1]!;
    if (this.options.voiceToken && tokensEqual(supplied, this.options.voiceToken)) {
      return { actor: this.options.voiceActor ?? "voice", origin: "voice" };
    }
    if (tokensEqual(supplied, this.options.token)) {
      return { actor: this.options.actor ?? "command-center", origin: "command_center" };
    }
    throw new HttpError(401, "Unauthorized", "Invalid bearer token", "UNAUTHORIZED");
  }

  private async readObject(request: IncomingMessage): Promise<Record<string, unknown>> {
    const contentType = request.headers["content-type"]?.split(";", 1)[0]?.trim().toLowerCase();
    if (contentType !== "application/json") {
      throw new HttpError(415, "Unsupported Media Type", "Expected application/json", "UNSUPPORTED_MEDIA_TYPE");
    }
    const limit = this.options.maxJsonBytes ?? DEFAULT_MAX_JSON_BYTES;
    const declaredLength = Number(request.headers["content-length"] ?? 0);
    if (declaredLength > limit) {
      request.resume();
      throw new HttpError(413, "Payload Too Large", `JSON body exceeds ${limit} bytes`, "PAYLOAD_TOO_LARGE");
    }
    const bytes = await readBody(request, limit);
    let value: unknown;
    try {
      value = JSON.parse(bytes.toString("utf8")) as unknown;
    } catch {
      throw new ValidationError("Request body is not valid JSON");
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ValidationError("Request body must be a JSON object");
    }
    return value as Record<string, unknown>;
  }

  private async readOptionalObject(request: IncomingMessage): Promise<Record<string, unknown>> {
    const contentLength = request.headers["content-length"];
    if ((contentLength === undefined || contentLength === "0") && request.headers["transfer-encoding"] === undefined) {
      return {};
    }
    return this.readObject(request);
  }

  private generatedVoiceEndpoint(utteranceId: string): string {
    const existing = this.generatedVoiceEndpoints.get(utteranceId);
    if (existing) {
      return existing;
    }
    const generated = new Date().toISOString();
    if (this.generatedVoiceEndpoints.size >= 2_048) {
      const oldest = this.generatedVoiceEndpoints.keys().next().value;
      if (oldest !== undefined) {
        this.generatedVoiceEndpoints.delete(oldest);
      }
    }
    this.generatedVoiceEndpoints.set(utteranceId, generated);
    return generated;
  }

  private openEventStream(request: IncomingMessage, response: ServerResponse): void {
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    response.write("event: ready\ndata: {\"type\":\"ready\"}\n\n");
    this.streams.add(response);

    const unsubscribe = this.options.control.subscribe?.((event) => {
      if (!response.writableEnded) {
        if (event.id) {
          response.write(`id: ${event.id.replace(/[\r\n]/g, "")}\n`);
        }
        response.write(`event: ${event.type.replace(/[\r\n]/g, "") || "message"}\n`);
        response.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    });
    const heartbeat = setInterval(() => {
      if (!response.writableEnded) {
        response.write(": keepalive\n\n");
      }
    }, this.options.heartbeatMs ?? 15_000);
    heartbeat.unref();
    const close = () => {
      clearInterval(heartbeat);
      unsubscribe?.();
      this.streams.delete(response);
    };
    request.once("close", close);
    response.once("close", close);
  }
}

export function createControlApi(options: ControlApiOptions): ControlApiServer {
  return new ControlApiServer(options);
}

export async function startControlApi(options: ControlApiOptions): Promise<ControlApiServer> {
  return new ControlApiServer(options).listen();
}

function tokensEqual(supplied: string, expected: string): boolean {
  const left = createHash("sha256").update(supplied).digest();
  const right = createHash("sha256").update(expected).digest();
  return timingSafeEqual(left, right);
}

function requireCommandCenter(principal: Principal): void {
  if (principal.origin === "voice") {
    throw new PolicyError("Voice credentials cannot authorize this operation");
  }
}

function requireVoice(voice: VoiceApiOptions | undefined): VoiceApiOptions {
  if (!voice) {
    throw new HttpError(
      503,
      "Service Unavailable",
      "Voice is not configured; set OPENAI_API_KEY for WebSocket voice or configure LiveKit",
      "VOICE_UNAVAILABLE",
    );
  }
  return voice;
}

function isCommandCenterPath(pathname: string): boolean {
  return pathname === "/" || pathname.startsWith("/assets/") || pathname === "/vendor/livekit-client.js";
}

function defaultVoiceProvider(wsUrl: string): VoiceProviderConfiguration {
  return {
    livekitUrl: wsUrl,
    sttProvider: "openai",
    sttModel: "gpt-4o-mini-transcribe",
    turnDetection: "vad",
  };
}

function requiredHeader(request: IncomingMessage, name: string): string {
  const value = request.headers[name];
  if (typeof value !== "string" || !value.trim() || value.length > 255) {
    throw new ValidationError(`A valid ${name} header is required`);
  }
  return value.trim();
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ValidationError(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function parseRepository(value: unknown): RepositoryScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError("repository must be an object");
  }
  const repository = value as Record<string, unknown>;
  const writablePaths = repository.writablePaths;
  if (!Array.isArray(writablePaths) || writablePaths.some((path) => typeof path !== "string")) {
    throw new ValidationError("repository.writablePaths must be a string array");
  }
  return {
    id: requiredString(repository.id, "repository.id"),
    root: requiredString(repository.root, "repository.root"),
    defaultBranch: requiredString(repository.defaultBranch, "repository.defaultBranch"),
    writablePaths: [...writablePaths] as string[],
  };
}

function parseIntent(value: unknown): SteeringIntent {
  if (value === "steer" || value === "cancel" || value === "queue" || value === "status") {
    return value;
  }
  throw new ValidationError("intent must be steer, cancel, queue, or status");
}

function parseDecision(value: unknown): ApprovalDecision {
  if (value === "APPROVED" || value === "approve") {
    return "APPROVED";
  }
  if (value === "REJECTED" || value === "reject") {
    return "REJECTED";
  }
  throw new ValidationError("decision must be APPROVED or REJECTED");
}

function parseApprovalStatus(value: string): Approval["status"] {
  if (["PENDING", "APPROVED", "REJECTED", "EXPIRED", "CANCELLED"].includes(value)) {
    return value as Approval["status"];
  }
  throw new ValidationError("Invalid approval status");
}

function defaultInstruction(intent: SteeringIntent): string {
  switch (intent) {
    case "steer":
    case "queue":
      throw new ValidationError(`instruction is required for ${intent}`);
    case "cancel":
      return "Cancel requested";
    case "status":
      return "Status requested";
  }
}

function decodePathPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new ValidationError("Invalid URL encoding");
  }
}

async function readBody(request: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    request.on("data", (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > limit) {
        tooLarge = true;
        chunks.length = 0;
      } else if (!tooLarge) {
        chunks.push(buffer);
      }
    });
    request.once("end", () => {
      if (tooLarge) {
        reject(new HttpError(413, "Payload Too Large", `JSON body exceeds ${limit} bytes`, "PAYLOAD_TOO_LARGE"));
      } else {
        resolve(Buffer.concat(chunks));
      }
    });
    request.once("aborted", () => reject(new HttpError(400, "Bad Request", "Request body was interrupted", "BAD_REQUEST")));
    request.once("error", reject);
  });
}

function sendJson(
  response: ServerResponse,
  status: number,
  value: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  response.writeHead(status, {
    "Content-Type": JSON_CONTENT_TYPE,
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  response.end(JSON.stringify(value));
}

function sendProblem(request: IncomingMessage, response: ServerResponse, error: unknown): void {
  const problem = toProblem(error);
  response.writeHead(problem.status, {
    "Content-Type": PROBLEM_CONTENT_TYPE,
    "Cache-Control": "no-store",
    ...(problem.status === 401 ? { "WWW-Authenticate": "Bearer" } : {}),
  });
  response.end(JSON.stringify({
    type: "about:blank",
    title: problem.title,
    status: problem.status,
    detail: problem.detail,
    code: problem.code,
    instance: request.url,
  }));
}

function toProblem(error: unknown): { status: number; title: string; detail: string; code: string } {
  if (error instanceof HttpError) {
    return { status: error.status, title: error.title, detail: error.message, code: error.code };
  }
  if (error instanceof PolicyError) {
    return { status: 403, title: "Forbidden", detail: error.message, code: error.code };
  }
  if (error instanceof ConflictError) {
    return { status: 409, title: "Conflict", detail: error.message, code: error.code };
  }
  if (error instanceof CrewError && error.code === "NOT_FOUND") {
    return { status: 404, title: "Not Found", detail: error.message, code: error.code };
  }
  if (error instanceof ValidationError) {
    return { status: 400, title: "Bad Request", detail: error.message, code: error.code };
  }
  if (error instanceof CrewError) {
    return { status: 422, title: "Unprocessable Entity", detail: error.message, code: error.code };
  }
  return {
    status: 500,
    title: "Internal Server Error",
    detail: "The request could not be completed",
    code: "INTERNAL_ERROR",
  };
}
