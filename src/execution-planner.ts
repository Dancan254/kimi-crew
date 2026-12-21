import {
  CONTRACT_VERSION,
  type ExecutionPlan,
  type Specification,
  type Task,
  type WorkerActivityUpdate,
  type WorkerAssignment,
} from "./contracts.js";
import { validateExecutionPlan } from "./execution-plan.js";
import { CrewError, ValidationError } from "./errors.js";
import { newId, now } from "./ids.js";
import { workerActivityFromSessionEvent, type KimiWorkerSessionFactory } from "./kimi-worker.js";
import { validateSpecification } from "./ship-club.js";
import type { WorkerSession, WorkerSessionEvent } from "./worker-session.js";

export interface PlannedTask {
  specification: Specification;
  executionPlan: ExecutionPlan;
}

export type WorkerObserver = (assignment: WorkerAssignment, update: WorkerActivityUpdate) => void;

export interface ExecutionPlanner {
  plan(task: Task, observe: WorkerObserver): Promise<PlannedTask>;
}

export interface KimiExecutionPlannerOptions {
  factory: KimiWorkerSessionFactory;
  identity?: string;
  timeoutMs?: number;
  maxOutputCharacters?: number;
}

export class KimiExecutionPlanner implements ExecutionPlanner {
  private readonly identity: string;
  private readonly timeoutMs: number;
  private readonly maxOutputCharacters: number;

  constructor(private readonly options: KimiExecutionPlannerOptions) {
    this.identity = options.identity ?? "kimi-code-specifier";
    this.timeoutMs = options.timeoutMs ?? 180_000;
    this.maxOutputCharacters = options.maxOutputCharacters ?? 200_000;
  }

  async plan(task: Task, observe: WorkerObserver): Promise<PlannedTask> {
    const deadline = Date.now() + this.timeoutMs;
    const assignment = plannerAssignment(task, this.timeoutMs);
    observe(assignment, { kind: "REGISTERED", summary: "Read-only Kimi specifier started" });
    let session: WorkerSession | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      session = await boundedSessionCreation(this.options.factory, task.repository.root, this.timeoutMs);
      observe(assignment, { kind: "SESSION", summary: "Started read-only Kimi planning session" });
      let output = "";
      let reasoning = false;
      let responding = false;
      const toolUpdates = new Set<string>();
      unsubscribe = session.subscribe((event) => {
        const update = workerActivityFromSessionEvent(event);
        if (update?.kind === "TOOL") {
          const signature = `${update.detail ?? ""}:${update.summary}`;
          if (toolUpdates.has(signature)) return;
          toolUpdates.add(signature);
        }
        if (update?.summary === "Kimi is reasoning") {
          if (!reasoning) observe(assignment, update);
          reasoning = true;
        } else if (update?.summary === "Kimi is preparing its result") {
          if (!responding) observe(assignment, update);
          responding = true;
        } else if (update) {
          observe(assignment, update);
        }
        const text = streamedText(event);
        if (text) output += text;
      });
      const turn = await boundedPrompt(session, buildPlannerPrompt(task), assignment.id, Math.max(1, deadline - Date.now()));
      if (turn.status !== "COMPLETED") {
        throw new CrewError(`Kimi planning turn ended ${turn.status.toLowerCase()}`, "PLANNER_TURN_FAILED", "model");
      }
      if (output.length > this.maxOutputCharacters) {
        throw new CrewError("Kimi planning output exceeded its size budget", "PLANNER_OUTPUT_LIMIT", "validation");
      }
      let planned: PlannedTask;
      try {
        planned = parsePlannedTask(output, this.identity);
      } catch (error) {
        const recoveryTimeoutMs = Math.min(60_000, deadline - Date.now());
        if (!output.trim() || recoveryTimeoutMs < 1_000) throw error;
        output = "";
        observe(assignment, { kind: "SESSION", summary: "Retrying the structured specification without repository changes" });
        const recovery = await boundedPrompt(
          session,
          buildPlannerRecoveryPrompt(task),
          `${assignment.id}:result-recovery`,
          recoveryTimeoutMs,
        );
        if (recovery.status !== "COMPLETED") {
          throw new CrewError("Kimi planning result recovery did not complete", "PLANNER_RESULT_RECOVERY_FAILED", "model");
        }
        planned = parsePlannedTask(output, this.identity);
      }
      observe(assignment, { kind: "COMPLETED", summary: "Specification and execution plan prepared" });
      return planned;
    } catch (error) {
      observe(assignment, {
        kind: "FAILED",
        summary: "Kimi specification failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      unsubscribe?.();
      if (session) await session.close();
    }
  }
}

export function parsePlannedTask(text: string, planner = "kimi-code-specifier"): PlannedTask {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ValidationError(`Kimi planner must return exactly one JSON object: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError("Kimi planner result must be an object");
  const record = value as Record<string, unknown>;
  const allowed = new Set(["specification", "kind", "acceptanceChecks", "commitMessage"]);
  for (const key of Object.keys(record)) if (!allowed.has(key)) throw new ValidationError(`Kimi planner returned unknown field ${key}`);
  for (const key of allowed) if (!(key in record)) throw new ValidationError(`Kimi planner is missing ${key}`);
  const specification = validateSpecification(record.specification);
  const executionPlan = validateExecutionPlan({
    schemaVersion: CONTRACT_VERSION,
    kind: record.kind,
    acceptanceChecks: record.acceptanceChecks,
    commitMessage: record.commitMessage,
    plannedAt: now(),
    planner,
  }, specification);
  return { specification, executionPlan };
}

function buildPlannerRecoveryPrompt(task: Task): string {
  return [
    "Do not inspect files, call tools, or change the repository. The planning turn has already completed.",
    "Convert the planning result into exactly one JSON object with no markdown or prose.",
    "Use the schema_version 1.0 specification, kind, acceptanceChecks, and commitMessage fields requested by the original prompt.",
    `Task objective: ${task.objective}`,
  ].join("\n\n");
}

function plannerAssignment(task: Task, timeoutMs: number): WorkerAssignment {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: newId("specifier"),
    taskId: task.id,
    attempt: Math.max(1, task.currentAttempt ?? 1),
    role: "specifier",
    objective: `Produce a testable specification and verification plan for: ${task.objective}`,
    inputContext: [`Repository: ${task.repository.id}`, "Read-only repository inspection is allowed"],
    excludedContext: ["Credentials", "Unrelated local files", "Worker transcripts"],
    writableScope: [],
    requiredSkills: [],
    allowedTools: ["read-only"],
    approvalPolicy: "No file changes, commits, pushes, pull requests, merges, deployments, or policy changes",
    budget: { maxWorkers: 1, maxRuntimeMs: timeoutMs, maxRetries: 0 },
    timeoutMs,
    worktreePath: task.repository.root,
    status: "RUNNING",
  };
}

function buildPlannerPrompt(task: Task): string {
  return [
    "You are the read-only Specifier for Kimi Crew. Inspect only the repository needed to define this task.",
    "Do not edit files, run mutating commands, commit, push, create pull requests, deploy, or change policy.",
    "Produce a Ship Club-compatible specification and deterministic acceptance checks for an isolated implementation worker.",
    "For a bug, at least one acceptance check must reproduce the defect on the current base and pass after the fix.",
    "For a feature, choose checks that prove the requested behavior without weakening existing tests.",
    "Every acceptance criterion must have at least one argv check. Use existing project tools and avoid shell interpolation.",
    "The implementation worker will add or update tests and code; your acceptance checks will be independently rerun before and after implementation.",
    "Return exactly one JSON object with no markdown or prose. Use this shape:",
    JSON.stringify({
      specification: {
        schema_version: "1.0",
        id: "spec-task-slug",
        title: "Concise title",
        problem: "Observed problem",
        outcome: "Desired behavior",
        acceptance_criteria: [{ id: "AC-1", statement: "Testable behavior", verification: ["Human-readable verification method"] }],
        non_goals: ["Explicit exclusions"],
        constraints: ["Relevant repository constraints"],
        risk: { level: "low", areas: ["Affected area"], rollback: "Revert the bounded change" },
      },
      kind: "bug | feature",
      acceptanceChecks: [{ criterionId: "AC-1", argv: ["npm", "test"], cwd: ".", timeoutMs: 120000 }],
      commitMessage: "type: concise change summary",
    }),
    "",
    `Repository root: ${task.repository.root}`,
    `Default branch: ${task.repository.defaultBranch}`,
    `Allowed implementation paths: ${task.repository.writablePaths.join(", ")}`,
    `User objective:\n${task.objective}`,
  ].join("\n");
}

async function boundedSessionCreation(factory: KimiWorkerSessionFactory, worktreePath: string, timeoutMs: number): Promise<WorkerSession> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  const creating = factory.create(worktreePath);
  void creating.then((lateSession) => {
    if (timedOut) void lateSession.close().catch(() => {});
  }).catch(() => {});
  try {
    return await Promise.race([
      creating,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new CrewError("Kimi planning session creation timed out", "PLANNER_TIMEOUT", "timeout"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function boundedPrompt(session: WorkerSession, text: string, operationId: string, timeoutMs: number) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      session.prompt([{ type: "text", text }], { operationId }),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          void session.cancel({ operationId: `timeout:${operationId}` }).catch(() => {});
          reject(new CrewError("Kimi planning session timed out", "PLANNER_TIMEOUT", "timeout"));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function streamedText(event: WorkerSessionEvent): string {
  if (event.type !== "update" || event.update.sessionUpdate !== "agent_message_chunk") return "";
  const content = event.update.content;
  return content && typeof content === "object" && !Array.isArray(content) &&
    (content as Record<string, unknown>).type === "text" && typeof (content as Record<string, unknown>).text === "string"
    ? (content as Record<string, unknown>).text as string
    : "";
}
