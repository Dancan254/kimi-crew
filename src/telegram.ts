import type { Approval, CompletionReport, RepositoryScope, SteeringIntent, Task } from "./contracts.js";
import type { CrewControl } from "./control-api.js";
import { CrewError, ValidationError } from "./errors.js";

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
}

export interface TelegramConnectorOptions {
  control: CrewControl;
  botToken: string;
  authorizedUserId: number | string;
  authorizedChatId: number | string;
  repository?: RepositoryScope;
  fetchTransport?: typeof fetch;
  maxRetries?: number;
  retryDelayMs?: number;
  pollTimeoutSeconds?: number;
  onError?: (error: unknown) => void;
}

type TelegramApiResponse<T> =
  | { ok: true; result: T }
  | { ok: false; description?: string };

const DEFAULT_RETRIES = 2;
const MAX_RETRIES = 10;
const UPDATE_CACHE_SIZE = 2_048;

export class TelegramConnector {
  private readonly fetchTransport: typeof fetch;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly pollTimeoutSeconds: number;
  private readonly seenUpdates = new Set<number>();
  private readonly updateOrder: number[] = [];
  private abortController = new AbortController();
  private running = false;
  private polling: Promise<void> | undefined;

  constructor(private readonly options: TelegramConnectorOptions) {
    if (!options.botToken) {
      throw new ValidationError("A Telegram bot token is required");
    }
    this.fetchTransport = options.fetchTransport ?? globalThis.fetch;
    this.maxRetries = Math.min(Math.max(options.maxRetries ?? DEFAULT_RETRIES, 0), MAX_RETRIES);
    this.retryDelayMs = Math.max(options.retryDelayMs ?? 250, 0);
    this.pollTimeoutSeconds = Math.min(Math.max(options.pollTimeoutSeconds ?? 30, 0), 50);
  }

  async start(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    this.abortController = new AbortController();
    this.polling = this.pollLoop();
    await Promise.resolve();
  }

  async stop(): Promise<void> {
    this.running = false;
    this.abortController.abort();
    await this.polling;
    this.polling = undefined;
  }

  async pollOnce(): Promise<number> {
    const body: Record<string, unknown> = {
      timeout: this.pollTimeoutSeconds,
      allowed_updates: ["message"],
    };
    if (this.lastUpdateId !== undefined) {
      body.offset = this.lastUpdateId + 1;
    }
    const updates = await this.api<TelegramUpdate[]>("getUpdates", body);
    for (const update of updates) {
      try {
        await this.handleUpdate(update);
      } finally {
        this.rememberUpdate(update.update_id);
        this.lastUpdateId = this.lastUpdateId === undefined
          ? update.update_id
          : Math.max(this.lastUpdateId, update.update_id);
      }
    }
    return updates.length;
  }

  private lastUpdateId?: number;

  async handleUpdate(update: TelegramUpdate): Promise<string | undefined> {
    if (this.seenUpdates.has(update.update_id)) {
      return undefined;
    }
    this.rememberUpdate(update.update_id);
    const message = update.message;
    if (!message || message.chat.type !== "private" || !message.from || !message.text) {
      return undefined;
    }
    if (String(message.from.id) !== String(this.options.authorizedUserId)
      || String(message.chat.id) !== String(this.options.authorizedChatId)) {
      return undefined;
    }
    const parsed = parseCommand(message.text);
    if (!parsed) {
      return undefined;
    }

    let response: string;
    try {
      response = await this.execute(parsed.command, parsed.args, update, message.from.id);
    } catch (error) {
      response = `Blocked: ${errorMessage(error)}`;
    }
    await this.api("sendMessage", { chat_id: message.chat.id, text: response });
    return response;
  }

  private async execute(
    command: string,
    args: string,
    update: TelegramUpdate,
    userId: number,
  ): Promise<string> {
    const actor = `telegram:${userId}`;
    switch (command) {
      case "task": {
        if (!args) {
          throw new ValidationError("Usage: /task <objective>");
        }
        if (!this.options.repository) {
          throw new ValidationError("No repository is configured for /task");
        }
        const task = await this.options.control.createTask({
          objective: args,
          repository: this.options.repository,
          idempotencyKey: `telegram:${update.update_id}`,
          origin: {
            interface: "telegram",
            actor,
            externalId: String(update.update_id),
          },
        });
        return [`Task created: ${task.id}`, `State: ${task.state}`].join("\n");
      }
      case "status": {
        if (args) {
          const task = await this.requireTask(args);
          const report = await this.options.control.getCompletionReport?.(task.id);
          return formatTaskReport(task, report);
        }
        const tasks = await this.options.control.listTasks();
        if (tasks.length === 0) {
          return "No tasks.";
        }
        return ["Tasks:", ...tasks.slice(0, 5).map((task) =>
          `- ${task.id} ${task.state} ${truncate(task.objective, 100)}`
        )].join("\n");
      }
      case "steer":
      case "queue": {
        const [taskId, instruction] = splitFirst(args);
        if (!taskId || !instruction) {
          throw new ValidationError(`Usage: /${command} <task-id> <instruction>`);
        }
        return this.steer(taskId, command, instruction, actor, update.update_id);
      }
      case "cancel": {
        const [taskId, reason] = splitFirst(args);
        if (!taskId) {
          throw new ValidationError("Usage: /cancel <task-id> [reason]");
        }
        return this.steer(taskId, "cancel", reason || "Cancelled from Telegram", actor, update.update_id);
      }
      case "approve":
      case "reject": {
        if (!args) {
          const approvals = await this.options.control.listApprovals({ status: "PENDING" });
          return formatPendingApprovals(approvals);
        }
        const [approvalId, note] = splitFirst(args);
        if (!approvalId) {
          throw new ValidationError(`Usage: /${command} <approval-id> [note]`);
        }
        const approval = await this.options.control.decideApproval({
          approvalId,
          decision: command === "approve" ? "APPROVED" : "REJECTED",
          actor,
          origin: "telegram",
          ...(note ? { note } : {}),
        });
        if (!approval) {
          throw notFound("Approval not found");
        }
        return [
          `${approval.status}: ${approval.id}`,
          `Task: ${approval.taskId}`,
          `Digest: ${approval.actionDigest}`,
        ].join("\n");
      }
      default:
        return "Commands: /task /status /steer /cancel /queue /approve /reject";
    }
  }

  private async steer(
    taskId: string,
    intent: SteeringIntent,
    instruction: string,
    actor: string,
    updateId: number,
  ): Promise<string> {
    const steering = await this.options.control.steerTask({
      taskId,
      intent,
      instruction,
      clientKey: `telegram:${updateId}`,
      actor,
      origin: "telegram",
    });
    return [
      `Steering ${steering.status}: ${steering.id}`,
      `Task: ${steering.taskId}`,
      `Intent: ${steering.intent}`,
    ].join("\n");
  }

  private async requireTask(taskId: string): Promise<Task> {
    const task = await this.options.control.getTask(taskId);
    if (!task) {
      throw notFound("Task not found");
    }
    return task;
  }

  private async pollLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.pollOnce();
      } catch (error) {
        if (!this.running || this.abortController.signal.aborted) {
          break;
        }
        this.options.onError?.(error);
        await delay(this.retryDelayMs, this.abortController.signal).catch(() => undefined);
      }
    }
  }

  private async api<T>(method: string, body: Record<string, unknown>): Promise<T> {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      if (this.abortController.signal.aborted) {
        throw new Error("Telegram connector stopped");
      }
      try {
        const response = await this.fetchTransport(
          `https://api.telegram.org/bot${this.options.botToken}/${method}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
            signal: this.abortController.signal,
          },
        );
        if (!response.ok) {
          const error = new Error(`Telegram returned HTTP ${response.status}`);
          if (response.status >= 400 && response.status < 500) {
            throw new NonRetryableTelegramError(error.message);
          }
          throw error;
        }
        const payload = await response.json() as TelegramApiResponse<T>;
        if (!payload.ok) {
          throw new NonRetryableTelegramError(payload.description || "Telegram rejected the request");
        }
        return payload.result;
      } catch (error) {
        lastError = error;
        if (error instanceof NonRetryableTelegramError || this.abortController.signal.aborted) {
          throw error;
        }
        if (attempt < this.maxRetries) {
          await delay(this.retryDelayMs * 2 ** attempt, this.abortController.signal);
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error("Telegram request failed");
  }

  private rememberUpdate(updateId: number): void {
    if (this.seenUpdates.has(updateId)) {
      return;
    }
    this.seenUpdates.add(updateId);
    this.updateOrder.push(updateId);
    if (this.updateOrder.length > UPDATE_CACHE_SIZE) {
      const oldest = this.updateOrder.shift();
      if (oldest !== undefined) {
        this.seenUpdates.delete(oldest);
      }
    }
  }
}

class NonRetryableTelegramError extends Error {}

export function createTelegramConnector(options: TelegramConnectorOptions): TelegramConnector {
  return new TelegramConnector(options);
}

export function formatTaskReport(task: Task, report?: CompletionReport): string {
  const blockers = report?.blocked ?? task.blockers;
  const limitations = [...task.limitations, ...(report?.limitations ?? [])];
  const lines = [
    `Task: ${task.id}`,
    `State: ${task.state}`,
    `Built:`,
    ...formatItems(report?.built, "Not reported"),
    `Verified:`,
    ...formatItems(report?.verified, "Not reported"),
    `Blocked:`,
    ...formatItems(blockers, "None"),
  ];
  if (limitations.length > 0) {
    lines.push("Limitations:", ...formatItems(limitations, "None"));
  }
  if (task.pullRequest ?? report?.pullRequest) {
    lines.push(`PR: ${(task.pullRequest ?? report?.pullRequest)!.url}`);
  }
  return lines.join("\n");
}

export function formatPendingApprovals(approvals: readonly Approval[]): string {
  const pending = approvals.filter((approval) => approval.status === "PENDING");
  if (pending.length === 0) {
    return "No pending approvals.";
  }
  return pending.slice(0, 5).flatMap((approval) => [
    `${approval.id} ${approval.kind} task=${approval.taskId}`,
    `Digest: ${approval.actionDigest}`,
    `Context: ${truncate(safeJson(approval.context), 500)}`,
  ]).join("\n");
}

function formatItems(items: readonly string[] | undefined, empty: string): string[] {
  if (!items || items.length === 0) {
    return [`- ${empty}`];
  }
  return items.slice(0, 5).map((item) => `- ${truncate(item, 300)}`);
}

function parseCommand(text: string): { command: string; args: string } | undefined {
  const match = /^\/([a-z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) {
    return undefined;
  }
  return { command: match[1]!, args: match[2]?.trim() ?? "" };
}

function splitFirst(value: string): [string | undefined, string] {
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(value.trim());
  return [match?.[1], match?.[2]?.trim() ?? ""];
}

function truncate(value: string, maxLength: number): string {
  return value.length > maxLength ? `${value.slice(0, maxLength - 1)}…` : value;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return "[unavailable]";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof CrewError || error instanceof Error ? error.message : "Unknown error";
}

function notFound(message: string): CrewError {
  return new CrewError(message, "NOT_FOUND", "validation");
}

async function delay(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (milliseconds === 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(resolve, milliseconds);
    signal.addEventListener("abort", () => {
      clearTimeout(timeout);
      reject(new Error("Telegram connector stopped"));
    }, { once: true });
  });
}
