import type {
  Approval,
  ExecutionPlan,
  PullRequestReference,
  Task,
  WorkerActivityUpdate,
  WorkerAssignment,
} from "./contracts.js";
import { commitActionDigest, type CommitAction, type CommitResult, type CommitRequest } from "./commit.js";
import type { CrewControlEvent } from "./control-api.js";
import { Coordinator } from "./coordinator.js";
import { pullRequestActionDigest, type DeliverPullRequestRequest, type PullRequestAction } from "./delivery.js";
import { redactSensitive } from "./evidence.js";
import type { ExecutionPlanner } from "./execution-planner.js";
import { Orchestrator, type AcceptanceCheck, type OrchestrationResult } from "./orchestrator.js";
import type { CommandExecutor } from "./process.js";
import type { ShipClubEndgameGate } from "./ship-club-endgame.js";
import type { WorkerAdapter } from "./worker.js";

export interface CommitExecutor {
  commit(request: CommitRequest): Promise<CommitResult>;
}

export interface DeliveryExecutor {
  deliver(request: DeliverPullRequestRequest): Promise<PullRequestReference>;
}

export interface ExecutionEventSource {
  subscribe(listener: (event: CrewControlEvent) => void): () => void;
}

export interface TaskExecutionServiceOptions {
  coordinator: Coordinator;
  events: ExecutionEventSource;
  planner: ExecutionPlanner;
  worker: WorkerAdapter;
  reviewer: WorkerAdapter;
  endgame?: ShipClubEndgameGate;
  commit: CommitExecutor;
  deliveryFactory: (task: Task, repository: string) => DeliveryExecutor;
  resolveRepository: (task: Task) => Promise<string>;
  processRunner?: CommandExecutor;
  workerTimeoutMs?: number;
  verificationTimeoutMs?: number;
  worktreeParentDirectory?: string;
  onUpdate?: (task: Task) => void;
  onClose?: () => Promise<void>;
  logger?: (message: string) => void;
}

export class TaskExecutionService {
  private readonly options: TaskExecutionServiceOptions;
  private readonly queue: string[] = [];
  private readonly queued = new Set<string>();
  private unsubscribe: (() => void) | undefined;
  private draining: Promise<void> | undefined;
  private stopped = true;

  constructor(options: TaskExecutionServiceOptions) {
    this.options = options;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.unsubscribe = this.options.events.subscribe((event) => {
      if (event.taskId && (event.type === "task.created" || event.type === "approval.decided")) this.schedule(event.taskId);
    });
    for (const task of this.options.coordinator.recover()) this.publish(task);
    for (const task of this.options.coordinator.listTasks()) {
      if (["INTAKE", "SPECIFYING", "READY", "INDEPENDENT_REVIEW"].includes(task.state) || (task.state === "AWAITING_HUMAN" && task.candidate)) {
        this.schedule(task.id);
      }
    }
  }

  async close(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.queue.length = 0;
    this.queued.clear();
    await this.options.onClose?.();
  }

  schedule(taskId: string): void {
    if (this.stopped || this.queued.has(taskId)) return;
    this.queued.add(taskId);
    this.queue.push(taskId);
    if (!this.draining) this.startDrain();
  }

  async settle(): Promise<void> {
    while (this.draining) await this.draining;
  }

  private startDrain(): void {
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (!this.stopped && this.queue.length) this.startDrain();
    });
  }

  private async drain(): Promise<void> {
    while (!this.stopped && this.queue.length) {
      const taskId = this.queue.shift()!;
      this.queued.delete(taskId);
      try {
        await this.advance(taskId);
      } catch (error) {
        this.block(taskId, error);
      }
    }
  }

  private async advance(taskId: string): Promise<void> {
    let task = this.options.coordinator.getTask(taskId);
    if (!task || ["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"].includes(task.state)) return;
    if (task.state === "INTAKE") {
      task = this.options.coordinator.transition({
        taskId,
        toState: "SPECIFYING",
        expectedVersion: task.version,
        actor: "kimi-crew-coordinator",
        reason: "Kimi is preparing a testable specification",
      });
      this.publish(task);
    }
    if (task.state === "SPECIFYING") {
      await this.specify(task);
      return;
    }
    if (task.state === "READY") {
      await this.execute(task);
      return;
    }
    if (task.state === "INDEPENDENT_REVIEW") {
      await this.prepareCommit(task);
      return;
    }
    if (task.state === "AWAITING_HUMAN") await this.advanceHumanApprovedActions(task);
  }

  private async specify(task: Task): Promise<void> {
    const planned = await this.options.planner.plan(task, (assignment, update) => this.observe(assignment, update));
    let current = this.options.coordinator.submitSpecification({
      taskId: task.id,
      specification: planned.specification,
      executionPlan: planned.executionPlan,
      expectedVersion: this.requireTask(task.id).version,
      actor: "kimi-code-specifier",
      reason: "Kimi produced acceptance criteria and independent verification commands",
    });
    const digest = this.options.coordinator.requestApproval({
      taskId: current.id,
      kind: "SPECIFICATION",
      actor: "kimi-code-specifier",
      expectedVersion: current.version,
      reason: "Approve the exact specification before Kimi implementation begins",
      context: {
        title: planned.specification.title,
        outcome: planned.specification.outcome,
        kind: planned.executionPlan.kind,
        acceptanceCriteria: planned.specification.acceptance_criteria.map((criterion) => ({
          id: criterion.id,
          statement: criterion.statement,
        })),
        acceptanceChecks: planned.executionPlan.acceptanceChecks,
        commitMessage: planned.executionPlan.commitMessage,
      },
    }).actionDigest;
    current = this.requireTask(task.id);
    this.publish(current);
    this.log(task.id, "specification_ready", { actionDigest: digest });
  }

  private async execute(task: Task): Promise<void> {
    const executionPlan = this.requirePlan(task);
    await this.options.resolveRepository(task);
    let current = this.options.coordinator.transition({
      taskId: task.id,
      toState: "BASELINING",
      expectedVersion: task.version,
      actor: "kimi-crew-orchestrator",
      reason: "Run independent baseline acceptance checks",
    });
    this.publish(current);
    const orchestrator = new Orchestrator({
      worker: this.options.worker,
      reviewer: this.options.reviewer,
      ...(this.options.endgame ? { endgame: this.options.endgame } : {}),
      ...(this.options.processRunner ? { processRunner: this.options.processRunner } : {}),
      onWorkerActivity: (assignment, update) => {
        if (assignment.role === "implementation" && update.kind === "REGISTERED") {
          const latest = this.requireTask(task.id);
          if (latest.state === "BASELINING") {
            const running = this.options.coordinator.transition({
              taskId: task.id,
              toState: "RUNNING",
              expectedVersion: latest.version,
              actor: "kimi-crew-orchestrator",
              reason: "Baseline observed; start the isolated Kimi implementation worker",
            });
            this.publish(running);
          }
        }
        this.observe(assignment, update);
      },
    });
    const result = await orchestrator.run({
      task: current,
      kind: executionPlan.kind,
      attempt: (task.currentAttempt ?? 0) + 1,
      acceptanceChecks: acceptanceChecks(executionPlan),
      maxImplementationReworks: 1,
      workerTimeoutMs: this.options.workerTimeoutMs ?? 600_000,
      verificationTimeoutMs: this.options.verificationTimeoutMs ?? 180_000,
      ...(this.options.worktreeParentDirectory ? { worktreeParentDirectory: this.options.worktreeParentDirectory } : {}),
    });
    current = this.options.coordinator.recordVerifiedCandidate(result, "kimi-crew-orchestrator");
    this.publish(current);
    await this.prepareCommit(current, result);
  }

  private async prepareCommit(task: Task, result?: OrchestrationResult): Promise<void> {
    this.requirePlan(task);
    let current = task;
    if (current.state === "INDEPENDENT_REVIEW") {
      current = this.options.coordinator.transition({
        taskId: current.id,
        toState: "AWAITING_HUMAN",
        expectedVersion: current.version,
        actor: "kimi-crew-orchestrator",
        reason: "Candidate verified; exact-patch commit approval is required",
      });
      this.publish(current);
    }
    const candidate = current.candidate;
    if (!candidate) throw new Error("Verified candidate is missing");
    const action = commitAction(task);
    this.ensureApproval(current, "COMMIT", commitActionDigest(action), {
      ...action,
      summary: result?.workerResult.summary ?? "Verified candidate is ready for an exact-patch commit",
    });
    this.log(current.id, "commit_approval_requested", { branch: candidate.branch });
  }

  private async advanceHumanApprovedActions(task: Task): Promise<void> {
    if (!task.candidate || task.pullRequest || task.blockers.length) return;
    const plan = this.requirePlan(task);
    const candidate = task.candidate;
    if (candidate.headSha === candidate.baseSha) {
      const action = commitAction(task);
      const approval = this.findApproval(task, "COMMIT", commitActionDigest(action));
      if (!approval) {
        await this.prepareCommit(task);
        return;
      }
      if (approval.status === "REJECTED") {
        this.recordHumanBlocker(task, "Commit approval was rejected; the reviewed candidate remains uncommitted");
        return;
      }
      if (approval.status !== "APPROVED") return;
      const committed = await this.options.commit.commit({
        taskId: task.id,
        actor: "kimi-crew-committer",
        message: plan.commitMessage,
        acceptanceChecks: acceptanceChecks(plan),
        checkTimeoutMs: this.options.verificationTimeoutMs ?? 180_000,
      });
      this.publish(committed.task);
      await this.requestPullRequestApproval(committed.task);
      return;
    }
    const repository = await this.options.resolveRepository(task);
    const action = pullRequestAction(task, repository);
    const approval = this.findApproval(task, "PULL_REQUEST", pullRequestActionDigest(action));
    if (!approval) {
      await this.requestPullRequestApproval(task);
      return;
    }
    if (approval.status === "REJECTED") {
      this.recordHumanBlocker(task, "Pull request approval was rejected; no branch was pushed and no PR was created by this action");
      return;
    }
    if (approval.status !== "APPROVED") return;
    const pullRequest = await this.options.deliveryFactory(task, repository).deliver({
      ...action,
      title: task.specification?.title ?? task.objective,
      summary: "Implemented by isolated Kimi Code workers with independent acceptance checks and review.",
    });
    const recorded = this.options.coordinator.recordPullRequest({
      taskId: task.id,
      pullRequest,
      expectedVersion: this.requireTask(task.id).version,
      actor: "kimi-crew-delivery",
      reason: `Authorized pull request #${pullRequest.number} opened; merge remains under GitHub and human control`,
    });
    this.publish(recorded);
    this.log(task.id, "pull_request_opened", { number: pullRequest.number, url: pullRequest.url });
  }

  private async requestPullRequestApproval(task: Task): Promise<void> {
    const repository = await this.options.resolveRepository(task);
    const action = pullRequestAction(task, repository);
    this.ensureApproval(task, "PULL_REQUEST", pullRequestActionDigest(action), {
      ...action,
      summary: "Push the exact committed branch and open one evidence-linked pull request",
    });
    this.publish(this.requireTask(task.id));
    this.log(task.id, "pull_request_approval_requested", { repository, branch: action.headBranch });
  }

  private ensureApproval(task: Task, kind: Approval["kind"], actionDigest: string, context: Record<string, unknown>): Approval {
    const existing = this.findApproval(task, kind, actionDigest);
    if (existing) return existing;
    const approval = this.options.coordinator.requestApproval({
      taskId: task.id,
      kind,
      actionDigest,
      context,
      actor: "kimi-crew-coordinator",
      expectedVersion: this.requireTask(task.id).version,
      reason: `${kind} approval requested with exact action context`,
    });
    this.publish(this.requireTask(task.id));
    return approval;
  }

  private findApproval(task: Task, kind: Approval["kind"], digest: string): Approval | undefined {
    return this.options.coordinator.store.listApprovals(task.id)
      .filter((approval) => approval.kind === kind && approval.actionDigest === digest)
      .at(-1);
  }

  private observe(assignment: WorkerAssignment, update: WorkerActivityUpdate): void {
    this.options.coordinator.observeWorkerActivity(assignment, update);
  }

  private requireTask(taskId: string): Task {
    const task = this.options.coordinator.getTask(taskId);
    if (!task) throw new Error(`Task ${taskId} disappeared during execution`);
    return task;
  }

  private requirePlan(task: Task): ExecutionPlan {
    if (!task.executionPlan) throw new Error("Task has no durable execution plan");
    return task.executionPlan;
  }

  private recordHumanBlocker(task: Task, reason: string): void {
    const blocked = this.options.coordinator.recordExecutionBlocker(task.id, reason, "kimi-crew-coordinator");
    this.publish(blocked);
  }

  private block(taskId: string, error: unknown): void {
    const task = this.options.coordinator.getTask(taskId);
    if (!task || ["COMPLETED", "FAILED", "CANCELLED", "BLOCKED"].includes(task.state)) return;
    const detail = redactSensitive(error instanceof Error ? error.message : String(error)).slice(0, 1200);
    const reason = `Execution ${task.state.toLowerCase()} failed: ${detail}`;
    try {
      const blocked = task.state === "AWAITING_HUMAN"
        ? this.options.coordinator.recordExecutionBlocker(task.id, reason, "kimi-crew-coordinator")
        : this.options.coordinator.transition({
            taskId,
            toState: "BLOCKED",
            expectedVersion: task.version,
            actor: "kimi-crew-coordinator",
            reason,
          });
      this.publish(blocked);
      this.log(taskId, "execution_blocked", { reason });
    } catch (blockError) {
      this.log(taskId, "execution_error", { reason, blockError: blockError instanceof Error ? blockError.message : String(blockError) });
    }
  }

  private publish(task: Task): void {
    try {
      this.options.onUpdate?.(task);
    } catch {
    }
  }

  private log(taskId: string, event: string, details: Record<string, unknown>): void {
    this.options.logger?.(JSON.stringify({ event, taskId, ...details }));
  }
}

function acceptanceChecks(plan: ExecutionPlan): AcceptanceCheck[] {
  return plan.acceptanceChecks.map((check) => ({
    criterionId: check.criterionId,
    argv: [...check.argv],
    ...(check.cwd === undefined ? {} : { cwd: check.cwd }),
    ...(check.timeoutMs === undefined ? {} : { timeoutMs: check.timeoutMs }),
  }));
}

function commitAction(task: Task): CommitAction {
  const candidate = task.candidate;
  if (!candidate) throw new Error("A reviewed candidate is required for commit approval");
  return {
    taskId: task.id,
    baseSha: candidate.baseSha,
    branch: candidate.branch,
    patchHash: candidate.patchHash,
    fingerprint: candidate.fingerprint,
    changedFiles: [...candidate.changedFiles].sort(),
  };
}

function pullRequestAction(task: Task, repository: string): PullRequestAction {
  const candidate = task.candidate;
  if (!candidate) throw new Error("A committed candidate is required for pull request approval");
  return {
    taskId: task.id,
    repository,
    baseBranch: task.repository.defaultBranch,
    headBranch: candidate.branch,
    headSha: candidate.headSha,
  };
}
