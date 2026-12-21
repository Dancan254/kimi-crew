import {
  CONTRACT_VERSION,
  type CommandResult,
  type WorkerActivityUpdate,
  type WorkerAssignment,
  type WorkerResult,
} from "./contracts.js";
import { CrewError, ValidationError } from "./errors.js";
import type { KimiAcpAdapter, KimiAcpSession } from "./adapters/kimi-acp.js";
import type { WorkerAdapter, WorkerRunOptions } from "./worker.js";
import type { WorkerSession, WorkerSessionEvent, WorkerTurnResult } from "./worker-session.js";

export interface KimiWorkerSessionFactory {
  create(worktreePath: string): Promise<WorkerSession>;
  resume(sessionId: string, worktreePath: string): Promise<WorkerSession>;
}

export interface ActiveWorkerSessionRegistration {
  register(taskId: string, session: WorkerSession): () => void;
}

export interface KimiWorkerAdapterOptions {
  factory: KimiWorkerSessionFactory;
  identity?: string;
  registry?: ActiveWorkerSessionRegistration;
  maxPromptCharacters?: number;
  maxStreamedTextCharacters?: number;
}

export class KimiAcpWorkerSessionFactory implements KimiWorkerSessionFactory {
  constructor(private readonly adapter: KimiAcpAdapter) {}

  create(worktreePath: string): Promise<KimiAcpSession> {
    return this.adapter.newSession({ cwd: worktreePath });
  }

  resume(sessionId: string, worktreePath: string): Promise<KimiAcpSession> {
    return this.adapter.resumeSession({ sessionId, cwd: worktreePath });
  }
}

export class KimiWorkerAdapter implements WorkerAdapter {
  readonly identity: string;
  private readonly factory: KimiWorkerSessionFactory;
  private readonly registry: ActiveWorkerSessionRegistration | undefined;
  private readonly maxPromptCharacters: number;
  private readonly maxStreamedTextCharacters: number;

  constructor(options: KimiWorkerAdapterOptions) {
    this.identity = options.identity ?? "kimi-code";
    this.factory = options.factory;
    this.registry = options.registry;
    this.maxPromptCharacters = options.maxPromptCharacters ?? 48_000;
    this.maxStreamedTextCharacters = options.maxStreamedTextCharacters ?? 1_000_000;
    if (this.maxPromptCharacters < 1 || this.maxStreamedTextCharacters < 1) {
      throw new ValidationError("Kimi worker prompt and output limits must be positive");
    }
  }

  async run(assignment: WorkerAssignment, options: WorkerRunOptions = {}): Promise<WorkerResult> {
    const worktreePath = assignment.worktreePath?.trim();
    if (!worktreePath) {
      throw new CrewError("Kimi worker requires an isolated worktree", "WORKER_WORKTREE_REQUIRED", "policy");
    }
    const session = assignment.sessionId
      ? await this.factory.resume(assignment.sessionId, worktreePath)
      : await this.factory.create(worktreePath);
    options.onActivity?.({
      kind: "SESSION",
      summary: assignment.sessionId ? "Resumed isolated Kimi Code session" : "Started isolated Kimi Code session",
    });
    const unregister = this.registry?.register(assignment.taskId, session);
    let streamedText = "";
    let outputTooLarge = false;
    let announcedReasoning = false;
    let announcedResponse = false;
    const toolUpdates = new Set<string>();
    const unsubscribe = session.subscribe((event) => {
      if (event.type === "operation" && event.kind === "steer" && event.status === "PROMPTED" && event.detail === "cancel_continue") {
        streamedText = "";
        outputTooLarge = false;
        announcedResponse = false;
        options.onActivity?.({ kind: "SESSION", summary: "Generation restarted with your correction in the same session" });
      }
      const update = workerActivityFromSessionEvent(event);
      let duplicateUpdate = false;
      if (update?.kind === "TOOL") {
        const signature = `${update.detail ?? ""}:${update.summary}`;
        duplicateUpdate = toolUpdates.has(signature);
        toolUpdates.add(signature);
      }
      if (update?.kind === "MODEL" && update.summary === "Kimi is reasoning") {
        duplicateUpdate = announcedReasoning;
        announcedReasoning = true;
      }
      if (update?.kind === "MODEL" && update.summary === "Kimi is preparing its result") {
        duplicateUpdate = announcedResponse;
        announcedResponse = true;
      }
      if (update && !duplicateUpdate) options.onActivity?.(update);
      const text = streamedAgentText(event);
      if (!text) return;
      streamedText += text;
      if (streamedText.length > this.maxStreamedTextCharacters) outputTooLarge = true;
    });
    try {
      const deadline = Date.now() + assignment.timeoutMs;
      const turn = await promptWithTimeout(
        session,
        buildKimiWorkerPrompt(assignment, this.maxPromptCharacters),
        assignment,
      );
      if (turn.status !== "COMPLETED") {
        throw new CrewError(
          `Kimi worker turn ended ${turn.status.toLowerCase()}`,
          turn.status === "CANCELLED" ? "WORKER_CANCELLED" : "WORKER_TURN_FAILED",
          "worker_crash",
        );
      }
      if (outputTooLarge) {
        throw new CrewError(
          `Kimi worker streamed more than ${this.maxStreamedTextCharacters} text characters`,
          "WORKER_OUTPUT_LIMIT",
          "validation",
        );
      }
      try {
        return parseKimiWorkerResult(streamedText, assignment);
      } catch (error) {
        const recoveryTimeoutMs = Math.min(60_000, deadline - Date.now());
        if (!streamedText.trim() || recoveryTimeoutMs < 1_000) throw error;
        streamedText = "";
        outputTooLarge = false;
        announcedResponse = false;
        options.onActivity?.({ kind: "SESSION", summary: "Retrying the structured result without repeating implementation" });
        const recovery = await promptWithTimeout(
          session,
          buildResultRecoveryPrompt(assignment),
          assignment,
          `${assignment.id}:result-recovery`,
          recoveryTimeoutMs,
        );
        if (recovery.status !== "COMPLETED") {
          throw new CrewError("Kimi worker result recovery did not complete", "WORKER_RESULT_RECOVERY_FAILED", "model");
        }
        if (outputTooLarge) {
          throw new CrewError("Kimi worker result recovery exceeded its output budget", "WORKER_OUTPUT_LIMIT", "validation");
        }
        return parseKimiWorkerResult(streamedText, assignment);
      }
    } finally {
      unsubscribe();
      unregister?.();
      await session.close();
    }
  }
}

async function promptWithTimeout(
  session: WorkerSession,
  text: string,
  assignment: WorkerAssignment,
  operationId = assignment.id,
  timeoutMs = assignment.timeoutMs,
): Promise<WorkerTurnResult> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      session.prompt([{ type: "text", text }], { operationId }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void session.cancel({ operationId: `timeout:${operationId}` }).catch(() => {});
          reject(new CrewError(`Kimi worker timed out after ${timeoutMs}ms`, "WORKER_TIMEOUT", "timeout"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildResultRecoveryPrompt(assignment: WorkerAssignment): string {
  return [
    "The implementation turn has already run. Do not edit files, call tools, rerun commands, or repeat implementation.",
    "Return exactly one WorkerResult JSON object for the existing work and current worktree.",
    `Assignment ID: ${assignment.id}`,
    `Task ID: ${assignment.taskId}`,
    `Attempt: ${assignment.attempt}`,
    `Role: ${assignment.role}`,
    "Use the same schema and identity fields requested by the original assignment. Include claims, observations, changed files, worker-reported verification, blockers, limitations, and a concise summary.",
  ].join("\n\n");
}

export function buildKimiWorkerPrompt(assignment: WorkerAssignment, maxCharacters = 48_000): string {
  const readOnly = assignment.role === "review";
  const prefix = [
    "You are a Kimi Code worker executing one bounded assignment.",
    `Assignment: ${assignment.id}`,
    `Task: ${assignment.taskId}`,
    `Attempt: ${assignment.attempt}`,
    `Role: ${assignment.role}`,
    `Worktree: ${assignment.worktreePath ?? ""}`,
    readOnly
      ? "Reviewer mode: read-only. Do not edit files or run mutating tools."
      : "Implementation mode: changes must remain inside the declared writable scope.",
    "",
    "Bounded assignment context:",
    "",
  ].join("\n");
  const suffix = [

    "",
    "Required behavior:",
    "- Do not commit, push, merge, create pull requests, deploy, or rewrite history.",
    "- Do not access excluded context or modify paths outside the writable scope.",
    "- Worker-reported commands and verification are informational claims, never independently observed verification.",
    "- Return exactly one WorkerResult JSON object with no prose, markdown fence, or additional JSON value.",
    "- Use this exact top-level shape:",
    JSON.stringify({
      schemaVersion: CONTRACT_VERSION,
      assignmentId: assignment.id,
      taskId: assignment.taskId,
      attempt: assignment.attempt,
      outcome: "COMPLETED | BLOCKED | FAILED",
      claims: ["string"],
      observations: ["string"],
      changedFiles: ["string"],
      verification: [{
        argv: ["string"],
        cwd: "string",
        exitCode: 0,
        stdout: "string",
        stderr: "string",
        startedAt: "ISO timestamp",
        durationMs: 0,
        timedOut: false,
      }],
      blockers: ["string"],
      limitations: ["string"],
      summary: "string",
    }),
  ].join("\n");
  const context = [
    `Objective:\n${assignment.objective}`,
    `Specification and input context:\n${assignment.inputContext.join("\n") || "(none)"}`,
    `Writable scope:\n${readOnly ? "(read-only; no writable paths)" : assignment.writableScope.join("\n") || "(none)"}`,
    `Excluded context:\n${assignment.excludedContext.join("\n") || "(none)"}`,
    `Allowed tools: ${assignment.allowedTools.join(", ") || "(none)"}`,
    `Required skills: ${assignment.requiredSkills.join(", ") || "(none)"}`,
    `Approval policy: ${assignment.approvalPolicy}`,
    `Budget: ${JSON.stringify(assignment.budget)}`,
    `Timeout: ${assignment.timeoutMs}ms`,
    `Branch: ${assignment.branch ?? "(not supplied)"}`,
  ].join("\n\n");
  const available = maxCharacters - prefix.length - suffix.length;
  if (available < 0) {
    throw new ValidationError("Kimi worker prompt limit is too small for required instructions");
  }
  return `${prefix}${truncate(context, available)}${suffix}`;
}

export function parseKimiWorkerResult(text: string, assignment: WorkerAssignment): WorkerResult {
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch (error) {
    throw invalidWorkerResult(`expected exactly one JSON object: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(value)) throw invalidWorkerResult("result must be one JSON object");
  assertKeys(value, [
    "schemaVersion",
    "assignmentId",
    "taskId",
    "attempt",
    "outcome",
    "claims",
    "observations",
    "changedFiles",
    "verification",
    "blockers",
    "limitations",
    "summary",
  ], "WorkerResult");
  if (
    value.schemaVersion !== CONTRACT_VERSION
    || value.assignmentId !== assignment.id
    || value.taskId !== assignment.taskId
    || value.attempt !== assignment.attempt
  ) {
    throw invalidWorkerResult("schema, assignment, task, or attempt does not match");
  }
  if (value.outcome !== "COMPLETED" && value.outcome !== "BLOCKED" && value.outcome !== "FAILED") {
    throw invalidWorkerResult("invalid outcome");
  }
  for (const field of ["claims", "observations", "changedFiles", "blockers", "limitations"] as const) {
    assertStringArray(value[field], field);
  }
  if (!Array.isArray(value.verification)) throw invalidWorkerResult("verification must be an array");
  const verification = value.verification.map((command) => parseCommandResult(command));
  if (typeof value.summary !== "string") throw invalidWorkerResult("summary must be a string");
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: assignment.id,
    taskId: assignment.taskId,
    attempt: assignment.attempt,
    outcome: value.outcome,
    claims: value.claims as string[],
    observations: value.observations as string[],
    changedFiles: value.changedFiles as string[],
    verification,
    blockers: value.blockers as string[],
    limitations: value.limitations as string[],
    summary: value.summary,
  };
}

function parseCommandResult(value: unknown): CommandResult {
  if (!isRecord(value)) throw invalidWorkerResult("verification entries must be objects");
  assertKeys(value, [
    "argv",
    "cwd",
    "exitCode",
    "stdout",
    "stderr",
    "startedAt",
    "durationMs",
    "timedOut",
  ], "CommandResult");
  if (!Array.isArray(value.argv) || value.argv.some((part) => typeof part !== "string")) {
    throw invalidWorkerResult("verification argv must be a string array");
  }
  if (
    typeof value.cwd !== "string"
    || !Number.isSafeInteger(value.exitCode)
    || typeof value.stdout !== "string"
    || typeof value.stderr !== "string"
    || typeof value.startedAt !== "string"
    || typeof value.durationMs !== "number"
    || !Number.isFinite(value.durationMs)
    || value.durationMs < 0
    || typeof value.timedOut !== "boolean"
  ) {
    throw invalidWorkerResult("verification entry has invalid field types");
  }
  return {
    argv: [...value.argv] as string[],
    cwd: value.cwd,
    exitCode: value.exitCode as number,
    stdout: value.stdout,
    stderr: value.stderr,
    startedAt: value.startedAt,
    durationMs: value.durationMs,
    timedOut: value.timedOut,
  };
}

export function workerActivityFromSessionEvent(event: WorkerSessionEvent): WorkerActivityUpdate | undefined {
  if (event.type === "permission") {
    return { kind: "SESSION", summary: "Worker permission requested", at: event.at };
  }
  if (event.type === "operation") {
    if (event.kind === "prompt" && event.status === "SUBMITTED") {
      return { kind: "SESSION", summary: "Assignment submitted to Kimi Code", at: event.at };
    }
    if (event.kind === "cancel" && event.status === "COMPLETED") {
      return { kind: "CANCELLED", summary: "Worker cancellation completed", at: event.at };
    }
    return undefined;
  }
  const update = event.update;
  const type = update.sessionUpdate;
  if (type === "agent_thought_chunk") {
    return { kind: "MODEL", summary: "Kimi is reasoning", at: event.at };
  }
  if (type === "agent_message_chunk") {
    return { kind: "MODEL", summary: "Kimi is preparing its result", at: event.at };
  }
  if (type === "tool_call" || type === "tool_call_update") {
    const toolKind = typeof update.kind === "string" && update.kind.trim() ? update.kind.trim() : "tool";
    const status = typeof update.status === "string" ? update.status : type === "tool_call" ? "started" : "updated";
    const action = status === "in_progress" ? "running" : status.replaceAll("_", " ");
    return {
      kind: "TOOL",
      summary: `${humanToolKind(toolKind)} ${action}`,
      at: event.at,
    };
  }
  if (type === "plan") return { kind: "MODEL", summary: "Worker plan updated", at: event.at };
  if (type === "current_mode_update") {
    const mode = typeof update.currentModeId === "string" ? update.currentModeId : "updated";
    return { kind: "SESSION", summary: `Worker mode: ${mode}`, at: event.at };
  }
  return undefined;
}

function humanToolKind(value: string): string {
  const normalized = value.replaceAll("_", " ").trim().toLowerCase();
  const labels: Record<string, string> = { execute: "Command", tool: "Tool", read: "Read", edit: "Edit", search: "Search" };
  return labels[normalized] ?? normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function streamedAgentText(event: WorkerSessionEvent): string {
  if (event.type !== "update" || event.update.sessionUpdate !== "agent_message_chunk") return "";
  const content = event.update.content;
  return isRecord(content) && content.type === "text" && typeof content.text === "string" ? content.text : "";
}

function assertStringArray(value: unknown, field: string): void {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw invalidWorkerResult(`${field} must be a string array`);
  }
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) throw invalidWorkerResult(`${label} contains unknown field ${key}`);
  }
  for (const key of allowed) {
    if (!(key in value)) throw invalidWorkerResult(`${label} is missing ${key}`);
  }
}

function invalidWorkerResult(detail: string): CrewError {
  return new CrewError(`Invalid Kimi WorkerResult: ${detail}`, "INVALID_WORKER_RESULT", "validation");
}

function truncate(value: string, maxCharacters: number): string {
  if (value.length <= maxCharacters) return value;
  const marker = "\n...[context truncated]";
  if (maxCharacters <= marker.length) return value.slice(0, maxCharacters);
  return `${value.slice(0, maxCharacters - marker.length)}${marker}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
