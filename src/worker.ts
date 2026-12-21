import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import { CONTRACT_VERSION, type CommandResult, type WorkerActivityUpdate, type WorkerAssignment, type WorkerResult } from "./contracts.js";
import { CrewError } from "./errors.js";
import { ProcessRunner, type CommandExecutor, type ProcessRunOptions, type Redaction } from "./process.js";

export interface WorkerRunOptions {
  onActivity?: (update: WorkerActivityUpdate) => void;
}

export interface WorkerAdapter {
  readonly identity: string;
  run(assignment: WorkerAssignment, options?: WorkerRunOptions): Promise<WorkerResult>;
}

export type FakeWorkerResponse = WorkerResult | ((assignment: WorkerAssignment) => WorkerResult | Promise<WorkerResult>);

export class FakeWorkerAdapter implements WorkerAdapter {
  readonly assignments: WorkerAssignment[] = [];
  private readonly responses: FakeWorkerResponse[];

  constructor(readonly identity = "fake-worker", responses: readonly FakeWorkerResponse[] = []) {
    this.responses = [...responses];
  }

  enqueue(response: FakeWorkerResponse): this {
    this.responses.push(response);
    return this;
  }

  async run(assignment: WorkerAssignment): Promise<WorkerResult> {
    this.assignments.push(structuredClone(assignment));
    const response = this.responses.shift();
    if (!response) {
      throw new CrewError(`No fake response queued for ${this.identity}`, "FAKE_WORKER_EXHAUSTED", "worker_crash");
    }
    const result = typeof response === "function" ? await response(assignment) : response;
    return structuredClone(result);
  }
}

export interface ProcessWorkerOptions {
  identity: string;
  command(assignment: WorkerAssignment): readonly string[];
  runner?: CommandExecutor;
  env?: NodeJS.ProcessEnv;
  redactions?: readonly Redaction[];
  reviewSandbox?: boolean;
}

export class ProcessWorkerAdapter implements WorkerAdapter {
  readonly identity: string;
  private readonly runner: CommandExecutor;
  private readonly options: ProcessWorkerOptions;

  constructor(options: ProcessWorkerOptions) {
    this.identity = options.identity;
    this.runner = options.runner ?? new ProcessRunner();
    this.options = options;
  }

  async run(assignment: WorkerAssignment, options: WorkerRunOptions = {}): Promise<WorkerResult> {
    if (!assignment.worktreePath) {
      throw new CrewError("Process worker requires an isolated worktree", "WORKER_WORKTREE_REQUIRED", "policy");
    }
    options.onActivity?.({ kind: "SESSION", summary: "Starting isolated worker process" });
    const runOptions: ProcessRunOptions = {
      cwd: assignment.worktreePath,
      timeoutMs: assignment.timeoutMs,
    };
    if (this.options.env) runOptions.env = this.options.env;
    if (this.options.redactions) runOptions.redactions = this.options.redactions;
    const argv = await this.commandArgv(assignment);
    const command: CommandResult = await this.runner.run(argv, runOptions);
    if (command.exitCode !== 0 || command.timedOut) {
      throw new CrewError(
        `Process worker failed (${command.exitCode}): ${command.stderr || command.stdout}`,
        command.timedOut ? "WORKER_TIMEOUT" : "WORKER_PROCESS_FAILED",
        command.timedOut ? "timeout" : "worker_crash",
      );
    }
    try {
      const result = JSON.parse(command.stdout) as WorkerResult;
      if (result.schemaVersion !== CONTRACT_VERSION) {
        throw new Error("unsupported schemaVersion");
      }
      return result;
    } catch (error) {
      throw new CrewError(
        `Process worker returned invalid WorkerResult JSON: ${(error as Error).message}`,
        "INVALID_WORKER_RESULT",
        "validation",
      );
    }
  }

  private async commandArgv(assignment: WorkerAssignment): Promise<readonly string[]> {
    const command = this.options.command(assignment);
    if (assignment.role !== "review" || this.options.reviewSandbox === false) return command;
    const bwrap = process.platform === "linux"
      ? await findExecutable("bwrap", this.options.env?.PATH ?? process.env.PATH)
      : undefined;
    if (!bwrap) {
      throw new CrewError(
        "Review sandbox requested but Linux bubblewrap is unavailable",
        "REVIEW_SANDBOX_UNAVAILABLE",
        "policy",
      );
    }
    const worktree = assignment.worktreePath!;
    return [
      bwrap,
      "--die-with-parent",
      "--new-session",
      "--unshare-all",
      "--ro-bind", "/", "/",
      "--ro-bind", worktree, worktree,
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--chdir", worktree,
      "--",
      ...command,
    ];
  }
}

async function findExecutable(name: string, pathValue: string | undefined): Promise<string | undefined> {
  for (const directory of (pathValue ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, name);
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
    }
  }
  return undefined;
}
