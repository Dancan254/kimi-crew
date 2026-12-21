import {
  CONTRACT_VERSION,
  type Approval,
  type CompletionReport,
  type Evidence,
  type ExecutionPlan,
  type PullRequestReference,
  type RepositoryScope,
  type Specification,
  type SteeringEvent,
  type SteeringIntent,
  type Task,
  type TaskOrigin,
  type TaskState,
  type WorkerAssignment,
  type WorkerActivity,
  type WorkerActivityUpdate,
  type WorkerResult,
  type WorkerSnapshot,
} from "./contracts.js";
import { ConflictError, ValidationError } from "./errors.js";
import { newId, now, stableHash } from "./ids.js";
import { validateExecutionPlan } from "./execution-plan.js";
import type { OrchestrationResult } from "./orchestrator.js";
import { validateEvidence, validateSpecification } from "./ship-club.js";
import { assertTaskTransition, isResumableState, isTerminalState } from "./state-machine.js";
import { SQLiteTaskStore, type MutationAudit, type TaskAuditRecord } from "./store.js";

export interface CreateTaskInput {
  intakeKey: string;
  origin: TaskOrigin;
  repository: RepositoryScope;
  objective: string;
  correlationId?: string;
}

export interface TransitionTaskInput {
  taskId: string;
  toState: TaskState;
  expectedVersion: number;
  actor: string;
  reason: string;
  evidenceReference?: string;
}

export interface SubmitSpecificationInput {
  taskId: string;
  specification: Specification;
  executionPlan?: ExecutionPlan;
  expectedVersion: number;
  actor: string;
  reason?: string;
  evidenceReference?: string;
}

export interface ApproveSpecificationInput {
  taskId: string;
  expectedVersion: number;
  actor: string;
  reason?: string;
  evidenceReference?: string;
}

export interface RequestApprovalInput {
  taskId: string;
  kind: Approval["kind"];
  actor: string;
  actionDigest?: string;
  context?: Record<string, unknown>;
  expectedVersion?: number;
  reason?: string;
  evidenceReference?: string;
}

export interface DecideApprovalInput {
  approvalId: string;
  decision: "APPROVED" | "REJECTED";
  actor: string;
  expectedVersion?: number;
  reason?: string;
  evidenceReference?: string;
}

export interface SteerInput {
  taskId: string;
  clientKey: string;
  intent: SteeringIntent;
  actor: string;
  instruction?: string;
  expectedVersion?: number;
  reason?: string;
  evidenceReference?: string;
}

export interface RecordWorkerResultInput {
  result: WorkerResult;
  expectedVersion: number;
  actor: string;
  reason?: string;
  evidenceReference?: string;
}

export interface RecordPullRequestInput {
  taskId: string;
  pullRequest: PullRequestReference;
  expectedVersion: number;
  actor: string;
  reason?: string;
}

export interface CompleteTaskInput {
  taskId: string;
  report: CompletionReport;
  expectedVersion: number;
  actor: string;
  reason?: string;
  evidenceReference?: string;
}

export interface CompletionResult {
  task: Task;
  report: CompletionReport;
}

export interface CoordinatorWorkerEvent {
  type: "worker.registered" | "worker.activity" | "worker.completed";
  taskId: string;
  data: { activity?: WorkerActivity; assignmentId: string };
  at: string;
}

const ACTIVE_RECOVERY_STATES: readonly TaskState[] = [
  "BASELINING",
  "RUNNING",
  "VERIFYING",
  "INDEPENDENT_REVIEW",
];

export class Coordinator {
  readonly store: SQLiteTaskStore;
  private readonly workerListeners = new Set<(event: CoordinatorWorkerEvent) => void>();

  constructor(storeOrFilename: SQLiteTaskStore | string) {
    this.store = typeof storeOrFilename === "string" ? new SQLiteTaskStore(storeOrFilename) : storeOrFilename;
  }

  close(): void {
    this.store.close();
  }

  createTask(input: CreateTaskInput): Task {
    requireNonEmpty(input.intakeKey, "intakeKey");
    requireNonEmpty(input.objective, "objective");
    requireNonEmpty(input.origin.actor, "origin.actor");
    const at = now();
    const task: Task = {
      schemaVersion: CONTRACT_VERSION,
      id: newId("task"),
      correlationId: input.correlationId ?? newId("cor"),
      intakeKey: input.intakeKey,
      intakeHash: stableHash({
        objective: input.objective,
        origin: input.origin,
        repository: input.repository,
      }),
      origin: input.origin,
      repository: input.repository,
      objective: input.objective,
      state: "INTAKE",
      version: 1,
      workerIds: [],
      evidenceIds: [],
      steeringIds: [],
      approvalIds: [],
      blockers: [],
      limitations: [],
      createdAt: at,
      updatedAt: at,
    };
    return this.store.createTask(task, {
      action: "task.intake",
      actor: input.origin.actor,
      reason: "Task intake accepted",
      at,
      details: { intakeKey: input.intakeKey },
    });
  }

  getTask(taskId: string): Task | undefined {
    return this.store.getTask(taskId);
  }

  listTasks(filter: { state?: TaskState } = {}): Task[] {
    const tasks = this.store.listTasks();
    return filter.state ? tasks.filter((task) => task.state === filter.state) : tasks;
  }

  listWorkers(taskId?: string): WorkerSnapshot[] {
    return this.store.listWorkers(taskId);
  }

  subscribeToWorkers(listener: (event: CoordinatorWorkerEvent) => void): () => void {
    this.workerListeners.add(listener);
    return () => this.workerListeners.delete(listener);
  }

  private publishWorkerEvent(event: CoordinatorWorkerEvent): void {
    for (const listener of [...this.workerListeners]) {
      try {
        listener(event);
      } catch {
      }
    }
  }

  transition(input: TransitionTaskInput): Task {
    const current = this.requireTask(input.taskId);
    assertTaskTransition(current, input.toState);
    if (input.toState === "READY") {
      this.assertCurrentSpecificationApproval(current);
    }
    const next: Task = { ...current, state: input.toState };
    if ((input.toState === "AWAITING_HUMAN" || input.toState === "BLOCKED") && isResumableState(current.state)) {
      next.resumeState = current.state;
    }
    if (current.resumeState === input.toState || isTerminalState(input.toState)) {
      delete next.resumeState;
    }
    if (input.toState === "BLOCKED") {
      next.blockers = appendUnique(current.blockers, input.reason);
    }
    return this.store.updateTask(next, input.expectedVersion, audit("task.transition", input.actor, input.reason, input));
  }

  submitSpecification(input: SubmitSpecificationInput): Task {
    const specification = validateSpecification(input.specification);
    const current = this.requireTask(input.taskId);
    if (current.state !== "SPECIFYING" && current.state !== "AWAITING_SPEC_APPROVAL") {
      throw new ValidationError("Specifications can only be submitted while specifying or awaiting specification approval");
    }
    const specificationHash = stableHash(specification);
    const executionPlan = input.executionPlan ? validateExecutionPlan(input.executionPlan, specification) : undefined;
    const next: Task = {
      ...current,
      state: "AWAITING_SPEC_APPROVAL",
      specification,
      ...(executionPlan ? { executionPlan } : {}),
    };
    if (!executionPlan && current.specification !== undefined && stableHash(current.specification) !== specificationHash) {
      delete next.executionPlan;
    }
    if (current.approvedSpecificationHash !== specificationHash) {
      delete next.approvedSpecificationHash;
    }
    return this.store.updateTask(
      next,
      input.expectedVersion,
      audit("specification.submitted", input.actor, input.reason ?? "Specification submitted for approval", {
        ...input,
        details: { specificationHash },
      }),
    );
  }

  requestApproval(input: RequestApprovalInput): Approval {
    const current = this.requireTask(input.taskId);
    if (isTerminalState(current.state)) {
      throw new ConflictError("Approvals cannot be requested for a terminal task");
    }
    let actionDigest = input.actionDigest;
    if (input.kind === "SPECIFICATION") {
      if (current.state !== "AWAITING_SPEC_APPROVAL" || !current.specification) {
        throw new ValidationError("Specification approval requires a submitted specification awaiting approval");
      }
      const currentDigest = stableHash(current.specification);
      if (actionDigest && actionDigest !== currentDigest) {
        throw new ConflictError("Specification approval digest does not match the current specification");
      }
      actionDigest = currentDigest;
    } else if (!actionDigest) {
      throw new ValidationError("actionDigest is required for non-specification approvals");
    }

    const at = now();
    const approval: Approval = {
      schemaVersion: CONTRACT_VERSION,
      id: newId("apr"),
      taskId: current.id,
      kind: input.kind,
      actionDigest,
      context: input.context ?? {},
      status: "PENDING",
      requestedBy: input.actor,
      requestedAt: at,
    };
    const next: Task = { ...current, approvalIds: [...current.approvalIds, approval.id] };
    this.store.addApproval(
      next,
      approval,
      input.expectedVersion ?? current.version,
      audit("approval.requested", input.actor, input.reason ?? `${input.kind} approval requested`, {
        ...input,
        at,
        details: { approvalId: approval.id, actionDigest },
      }),
    );
    return approval;
  }

  approveSpecification(input: ApproveSpecificationInput): Task {
    const current = this.requireTask(input.taskId);
    if (current.state !== "AWAITING_SPEC_APPROVAL" || !current.specification) {
      throw new ValidationError("Task has no specification awaiting approval");
    }
    if (current.version !== input.expectedVersion) {
      throw new ConflictError(`Task ${current.id} is at version ${current.version}, expected ${input.expectedVersion}`);
    }
    const digest = stableHash(current.specification);
    let approval = this.store
      .listApprovals(current.id)
      .find((candidate) => candidate.kind === "SPECIFICATION" && candidate.status === "PENDING" && candidate.actionDigest === digest);
    if (!approval) {
      approval = this.requestApproval({
        taskId: current.id,
        kind: "SPECIFICATION",
        actor: input.actor,
        expectedVersion: current.version,
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.evidenceReference ? { evidenceReference: input.evidenceReference } : {}),
      });
    }
    const refreshed = this.requireTask(current.id);
    this.decideApproval({
      approvalId: approval.id,
      decision: "APPROVED",
      actor: input.actor,
      expectedVersion: refreshed.version,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.evidenceReference ? { evidenceReference: input.evidenceReference } : {}),
    });
    return this.requireTask(current.id);
  }

  decideApproval(input: DecideApprovalInput): Approval {
    const approval = this.store.getApproval(input.approvalId);
    if (!approval) {
      throw new ValidationError(`Unknown approval ${input.approvalId}`);
    }
    if (approval.status !== "PENDING") {
      throw new ConflictError(`Approval ${approval.id} is already ${approval.status}`);
    }
    const current = this.requireTask(approval.taskId);
    const at = now();
    const decided: Approval = {
      ...approval,
      status: input.decision,
      decidedBy: input.actor,
      decidedAt: at,
    };
    const next: Task = { ...current };
    if (approval.kind === "SPECIFICATION") {
      if (current.state !== "AWAITING_SPEC_APPROVAL" || !current.specification) {
        throw new ConflictError("The task is no longer awaiting specification approval");
      }
      if (stableHash(current.specification) !== approval.actionDigest) {
        throw new ConflictError("The specification changed after this approval was requested");
      }
      if (input.decision === "APPROVED") {
        next.state = "READY";
        next.approvedSpecificationHash = approval.actionDigest;
      } else {
        next.state = "SPECIFYING";
        delete next.approvedSpecificationHash;
      }
      delete next.resumeState;
    }
    this.store.updateApproval(
      next,
      decided,
      input.expectedVersion ?? current.version,
      audit("approval.decided", input.actor, input.reason ?? `${approval.kind} approval ${input.decision.toLowerCase()}`, {
        ...input,
        at,
        details: { approvalId: approval.id, decision: input.decision },
      }),
    );
    return decided;
  }

  steer(input: SteerInput): SteeringEvent {
    requireNonEmpty(input.clientKey, "clientKey");
    const current = this.requireTask(input.taskId);
    const instruction = input.instruction ?? "";
    const existing = this.store.getSteeringEvent(current.id, input.clientKey);
    if (existing) {
      if (
        existing.intent !== input.intent ||
        existing.instruction !== instruction ||
        existing.actor !== input.actor
      ) {
        throw new ConflictError(`Steering client key ${input.clientKey} was reused with different input`);
      }
      return existing;
    }

    const at = now();
    const next: Task = { ...current };
    let status: SteeringEvent["status"];
    let detail: string | undefined;
    if (input.intent === "cancel") {
      if (isTerminalState(current.state)) {
        status = "SKIPPED";
        detail = `Task is already ${current.state}`;
      } else {
        next.state = "CANCELLED";
        delete next.resumeState;
        status = "OBSERVED";
      }
    } else if (input.intent === "queue") {
      status = isTerminalState(current.state) ? "SKIPPED" : "DEFERRED";
      if (status === "SKIPPED") detail = `Task is ${current.state}`;
    } else if (input.intent === "status") {
      status = "OBSERVED";
      detail = `Task status recorded as ${current.state}`;
    } else {
      status = isTerminalState(current.state) ? "SKIPPED" : "RECEIVED";
      if (status === "SKIPPED") detail = `Task is ${current.state}`;
    }

    const event: SteeringEvent = {
      schemaVersion: CONTRACT_VERSION,
      id: newId("ste"),
      taskId: current.id,
      sequence: this.store.listSteeringEvents(current.id).length + 1,
      clientKey: input.clientKey,
      intent: input.intent,
      instruction,
      actor: input.actor,
      status,
      receivedAt: at,
      ...(status === "OBSERVED" ? { acceptedAt: at } : {}),
      ...(status === "OBSERVED" || status === "SKIPPED" ? { observedAt: at } : {}),
      ...(detail ? { detail } : {}),
    };
    next.steeringIds = [...current.steeringIds, event.id];
    this.store.addSteeringEvent(
      next,
      event,
      input.expectedVersion ?? current.version,
      audit("steering.received", input.actor, input.reason ?? `${input.intent} steering received`, {
        ...input,
        at,
        details: { steeringId: event.id, clientKey: input.clientKey, sequence: event.sequence },
      }),
    );
    return event;
  }

  registerWorkerAssignment(assignment: WorkerAssignment, actor: string): Task {
    if (assignment.schemaVersion !== CONTRACT_VERSION) {
      throw new ValidationError("Worker assignment schemaVersion is not supported");
    }
    if (!assignment.id.trim() || !Number.isSafeInteger(assignment.attempt) || assignment.attempt < 1) {
      throw new ValidationError("Worker assignment requires a nonempty ID and positive integer attempt");
    }
    const current = this.requireTask(assignment.taskId);
    if (current.activeAssignmentId === assignment.id && current.currentAttempt === assignment.attempt) {
      return current;
    }
    assertAssignmentSourceState(current, assignment.role);
    if (current.currentAttempt !== undefined && assignment.attempt < current.currentAttempt) {
      throw new ConflictError(`Worker assignment attempt ${assignment.attempt} is older than fenced attempt ${current.currentAttempt}`);
    }
    const next: Task = {
      ...current,
      currentAttempt: assignment.attempt,
      activeAssignmentId: assignment.id,
      workerIds: appendUnique(current.workerIds, assignment.id),
    };
    const stored = this.store.registerWorkerAssignment(
      next,
      assignment,
      current.version,
      audit("worker.assignment.registered", actor, `Registered ${assignment.role} assignment ${assignment.id}`, {
        details: { assignmentId: assignment.id, attempt: assignment.attempt, role: assignment.role },
      }),
    );
    const activity = this.store.listWorkerActivity(assignment.id).at(-1);
    this.publishWorkerEvent({
      type: "worker.registered",
      taskId: assignment.taskId,
      data: { assignmentId: assignment.id, ...(activity ? { activity } : {}) },
      at: stored.updatedAt,
    });
    return stored;
  }

  observeWorkerActivity(assignment: WorkerAssignment, update: WorkerActivityUpdate): WorkerActivity {
    const activity = this.store.observeWorkerActivity(assignment, update);
    this.publishWorkerEvent({
      type: update.kind === "REGISTERED" ? "worker.registered" : "worker.activity",
      taskId: assignment.taskId,
      data: { assignmentId: assignment.id, activity },
      at: activity.at,
    });
    return activity;
  }

  recordWorkerResult(input: RecordWorkerResultInput): Task {
    validateWorkerResultEnvelope(input.result);
    const current = this.requireTask(input.result.taskId);
    const existing = this.store.getWorkerResult(input.result.assignmentId, input.result.attempt);
    if (existing) {
      if (stableHash(existing) !== stableHash(input.result)) {
        throw new ConflictError("Worker assignment attempt already has a different result");
      }
      return current;
    }
    if (isTerminalState(current.state)) {
      return current;
    }
    assertWorkerResultSourceState(current, input.result.outcome);
    if (current.activeAssignmentId !== input.result.assignmentId) {
      throw new ConflictError(`Worker result ${input.result.assignmentId} is not the active registered assignment`);
    }
    if (current.currentAttempt !== input.result.attempt) {
      throw new ConflictError(
        `Worker result attempt ${input.result.attempt} does not match registered attempt ${current.currentAttempt ?? "none"}`,
      );
    }
    const evidenceReference = input.evidenceReference ?? `worker://${input.result.assignmentId}/${input.result.attempt}`;
    const next: Task = {
      ...current,
      workerIds: appendUnique(current.workerIds, input.result.assignmentId),
      evidenceIds: appendUnique(current.evidenceIds, evidenceReference),
      blockers: mergeUnique(current.blockers, input.result.blockers),
      limitations: mergeUnique(current.limitations, input.result.limitations),
    };
    delete next.activeAssignmentId;
    if (input.result.outcome === "FAILED" || input.result.outcome === "BLOCKED") {
      if (input.result.outcome === "FAILED") {
        next.state = "FAILED";
        delete next.resumeState;
      } else {
        next.state = "BLOCKED";
        if (isResumableState(current.state)) next.resumeState = current.state;
        next.blockers = appendUnique(next.blockers, input.result.summary);
      }
    } else if (current.state === "RUNNING") {
      next.state = "VERIFYING";
    } else if (current.state === "VERIFYING") {
      next.state = "INDEPENDENT_REVIEW";
    } else {
      throw new ValidationError(`Worker completion results are not allowed from ${current.state}`);
    }
    const stored = this.store.addWorkerResult(next, input.result, input.expectedVersion, {
      action: "worker.result.recorded",
      actor: input.actor,
      reason: input.reason ?? input.result.summary,
      evidenceReference,
      details: {
        assignmentId: input.result.assignmentId,
        attempt: input.result.attempt,
        outcome: input.result.outcome,
        claims: input.result.claims,
        observations: input.result.observations,
        changedFiles: input.result.changedFiles,
        verification: input.result.verification,
      },
    });
    this.publishWorkerEvent({
      type: "worker.completed",
      taskId: stored.id,
      data: { assignmentId: input.result.assignmentId },
      at: stored.updatedAt,
    });
    return stored;
  }

  recordVerifiedCandidate(result: OrchestrationResult, actor: string): Task {
    requireNonEmpty(actor, "actor");
    validateWorkerResultEnvelope(result.workerResult);
    validateWorkerResultEnvelope(result.reviewResult);
    const current = this.requireTask(result.taskId);
    const candidateFingerprint = requiredString(result.candidateFingerprint, "candidateFingerprint");
    const patchHash = requiredString(result.patchHash, "patchHash");
    requiredString(result.baseSha, "baseSha");
    requiredString(result.candidateSha, "candidateSha");
    requiredString(result.worktree.branch, "worktree.branch");
    requiredString(result.worktree.path, "worktree.path");
    if (!Number.isSafeInteger(result.attempt) || result.attempt < 1) {
      throw new ValidationError("Candidate attempt must be a positive integer");
    }
    if (
      result.workerResult.taskId !== current.id ||
      result.reviewResult.taskId !== current.id ||
      result.workerResult.attempt !== result.attempt ||
      result.reviewResult.attempt !== result.attempt ||
      result.workerResult.outcome !== "COMPLETED" ||
      result.reviewResult.outcome !== "COMPLETED"
    ) {
      throw new ValidationError("Verified candidate worker results must be matching completed results for the candidate attempt");
    }
    const evidenceIds = result.evidence.map((evidence) => evidence.id);
    if (new Set(evidenceIds).size !== evidenceIds.length) {
      throw new ValidationError("Verified candidate evidence IDs must be unique");
    }
    for (const evidence of result.evidence) {
      if (evidence.schemaVersion !== CONTRACT_VERSION || evidence.taskId !== current.id || !evidence.id.trim()) {
        throw new ValidationError("Evidence records must use the current schema and candidate task with nonempty IDs");
      }
    }
    if (
      current.state === "INDEPENDENT_REVIEW" &&
      current.candidate?.attempt === result.attempt &&
      current.candidate.fingerprint === candidateFingerprint &&
      current.candidate.patchHash === patchHash &&
      current.endgameEvidence !== undefined &&
      stableHash(current.endgameEvidence) === stableHash(result.endgameEvidence) &&
      canonicalStringArrayEqual(current.evidenceIds, evidenceIds)
    ) {
      return current;
    }
    if (current.state !== "RUNNING") {
      throw new ValidationError("Verified candidates can only be recorded from RUNNING");
    }
    if (current.currentAttempt !== undefined && result.attempt < current.currentAttempt) {
      throw new ConflictError(`Candidate attempt ${result.attempt} is older than fenced attempt ${current.currentAttempt}`);
    }
    const specification = this.assertCurrentSpecificationApproval(current);
    const endgameEvidence = validateEvidence(result.endgameEvidence, specification);
    if (endgameEvidence.status !== "verified") {
      throw new ValidationError("Verified candidate recording requires verified endgame evidence");
    }
    if (result.worktree.baseSha !== result.baseSha) {
      throw new ValidationError("Candidate worktree base does not match the orchestration base SHA");
    }

    const shared: Task = {
      ...current,
      currentAttempt: result.attempt,
      evidenceIds,
      blockers: mergeUnique(current.blockers, [...result.workerResult.blockers, ...result.reviewResult.blockers]),
      limitations: mergeUnique(current.limitations, [
        ...result.workerResult.limitations,
        ...result.reviewResult.limitations,
        ...(endgameEvidence.limitations ?? []),
      ]),
    };
    delete shared.activeAssignmentId;
    const implementationTask: Task = {
      ...shared,
      state: "VERIFYING",
      workerIds: appendUnique(current.workerIds, result.workerResult.assignmentId),
    };
    const reviewTask: Task = {
      ...shared,
      state: "INDEPENDENT_REVIEW",
      workerIds: appendUnique(implementationTask.workerIds, result.reviewResult.assignmentId),
      candidate: {
        baseSha: result.baseSha,
        headSha: result.candidateSha,
        branch: result.worktree.branch,
        worktreePath: result.worktree.path,
        fingerprint: candidateFingerprint,
        patchHash,
        changedFiles: [...result.changedFiles],
        attempt: result.attempt,
      },
      endgameEvidence,
    };
    const stored = this.store.recordVerifiedCandidate({
      implementationTask,
      implementationResult: result.workerResult,
      implementationAudit: {
        action: "candidate.implementation.recorded",
        actor,
        reason: "Verified candidate implementation recorded",
        ...(evidenceIds[0] ? { evidenceReference: evidenceIds[0] } : {}),
        details: { attempt: result.attempt, evidenceIds },
      },
      reviewTask,
      reviewResult: result.reviewResult,
      reviewAudit: {
        action: "candidate.verified",
        actor,
        reason: "Candidate verification and independent review recorded",
        ...(evidenceIds[0] ? { evidenceReference: evidenceIds[0] } : {}),
        details: {
          attempt: result.attempt,
          candidateFingerprint,
          patchHash,
          changedFiles: result.changedFiles,
          evidenceIds,
        },
      },
      evidence: result.evidence,
      expectedVersion: current.version,
    });
    for (const workerResult of [result.workerResult, result.reviewResult]) {
      this.publishWorkerEvent({
        type: "worker.completed",
        taskId: stored.id,
        data: { assignmentId: workerResult.assignmentId },
        at: stored.updatedAt,
      });
    }
    return stored;
  }

  getEvidence(evidenceId: string): Evidence | undefined {
    return this.store.getEvidence(evidenceId);
  }

  listEvidence(taskId: string): Evidence[] {
    return this.store.listEvidence(taskId);
  }

  saveEvidence(evidence: Evidence, mutationAudit?: MutationAudit): Evidence {
    return mutationAudit ? this.store.saveEvidence(evidence, mutationAudit) : this.store.saveEvidence(evidence);
  }

  recordExecutionBlocker(taskId: string, reason: string, actor: string): Task {
    requireNonEmpty(reason, "reason");
    const current = this.requireTask(taskId);
    if (isTerminalState(current.state)) return current;
    const next: Task = {
      ...current,
      blockers: appendUnique(current.blockers, reason),
    };
    return this.store.updateTask(next, current.version, audit("execution.blocker.recorded", actor, reason, { details: { reason } }));
  }

  recordPullRequest(input: RecordPullRequestInput): Task {
    const current = this.requireTask(input.taskId);
    const candidate = current.candidate;
    if (current.state !== "AWAITING_HUMAN" || !candidate || candidate.headSha === candidate.baseSha) {
      throw new ValidationError("Pull request recording requires a committed candidate awaiting human review");
    }
    const reference = input.pullRequest;
    if (
      !Number.isSafeInteger(reference.number) || reference.number < 1 || !reference.url.trim()
      || reference.headSha !== candidate.headSha
      || reference.headBranch !== candidate.branch
      || reference.baseBranch !== current.repository.defaultBranch
    ) {
      throw new ValidationError("Pull request reference does not match the committed candidate");
    }
    const next: Task = { ...current, pullRequest: reference };
    return this.store.updateTask(
      next,
      input.expectedVersion,
      audit("pull_request.recorded", input.actor, input.reason ?? `Pull request #${reference.number} opened`, {
        details: { pullRequest: reference },
      }),
    );
  }

  completeTask(input: CompleteTaskInput): CompletionResult {
    const current = this.requireTask(input.taskId);
    if (current.state !== "INDEPENDENT_REVIEW") {
      throw new ValidationError("Only tasks in independent review can be completed");
    }
    if (!current.candidate || !current.endgameEvidence || current.currentAttempt !== current.candidate.attempt) {
      throw new ValidationError("Completion requires a current verified candidate and endgame evidence");
    }
    const specification = this.assertCurrentSpecificationApproval(current);
    validateEvidence(current.endgameEvidence, specification);
    if (current.endgameEvidence.status !== "verified") {
      throw new ValidationError("Completion requires verified endgame evidence");
    }
    for (const evidenceId of current.evidenceIds) {
      if (this.store.getEvidence(evidenceId)?.taskId !== current.id) {
        throw new ValidationError(`Completion evidence ${evidenceId} is missing from durable storage`);
      }
    }
    const next: Task = {
      ...current,
      state: "COMPLETED",
      blockers: mergeUnique(current.blockers, input.report.blocked),
      limitations: mergeUnique(current.limitations, input.report.limitations),
      evidenceIds: mergeUnique(current.evidenceIds, input.report.evidence),
      ...(input.report.pullRequest ? { pullRequest: input.report.pullRequest } : {}),
    };
    delete next.resumeState;
    const task = this.store.completeTask(
      next,
      input.report,
      input.expectedVersion,
      audit("task.completed", input.actor, input.reason ?? "Task completion report accepted", {
        ...input,
        details: input.report,
      }),
    );
    return { task, report: input.report };
  }

  getCompletionReport(taskId: string): CompletionReport | undefined {
    return this.store.getCompletionReport(taskId);
  }

  getAudit(taskId: string): TaskAuditRecord[] {
    return this.store.getAudit(taskId);
  }

  recover(): Task[] {
    const fenced: Task[] = [];
    for (const task of this.store.listTasks()) {
      if (!ACTIVE_RECOVERY_STATES.includes(task.state) || !isResumableState(task.state)) continue;
      const previousState = task.state;
      const fencedAttempt = Math.max(1, task.currentAttempt ?? 1) + 1;
      const reason = `Recovery blocked ${previousState} pending explicit reconciliation; attempt ${fencedAttempt - 1} and older responses are fenced`;
      const next: Task = {
        ...task,
        state: "BLOCKED",
        resumeState: previousState,
        currentAttempt: fencedAttempt,
        blockers: appendUnique(task.blockers, reason),
      };
      delete next.activeAssignmentId;
      fenced.push(this.store.updateTask(next, task.version, {
        action: "recovery.fenced",
        actor: "coordinator.recovery",
        reason,
        details: { previousState, fencedAttempt },
      }));
    }
    return fenced;
  }

  private assertCurrentSpecificationApproval(task: Task): Specification {
    if (!task.specification || !task.approvedSpecificationHash) {
      throw new ValidationError("A current approved specification is required");
    }
    const specification = validateSpecification(task.specification);
    const digest = stableHash(specification);
    if (task.approvedSpecificationHash !== digest) {
      throw new ConflictError("The approved specification hash does not match the exact current specification");
    }
    const approved = this.store.listApprovals(task.id).some(
      (approval) =>
        approval.kind === "SPECIFICATION" &&
        approval.status === "APPROVED" &&
        approval.actionDigest === digest,
    );
    if (!approved) {
      throw new ValidationError("No approved specification approval matches the current specification hash");
    }
    return specification;
  }

  private requireTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new ValidationError(`Unknown task ${taskId}`);
    }
    return task;
  }
}

function audit(
  action: string,
  actor: string,
  reason: string,
  input: { evidenceReference?: string; at?: string; details?: unknown },
): MutationAudit {
  requireNonEmpty(actor, "actor");
  requireNonEmpty(reason, "reason");
  return {
    action,
    actor,
    reason,
    ...(input.evidenceReference ? { evidenceReference: input.evidenceReference } : {}),
    ...(input.at ? { at: input.at } : {}),
    ...(input.details === undefined ? {} : { details: input.details }),
  };
}

function requireNonEmpty(value: string, name: string): void {
  if (!value.trim()) {
    throw new ValidationError(`${name} must not be empty`);
  }
}

function appendUnique(values: string[], value: string): string[] {
  return values.includes(value) ? values : [...values, value];
}

function mergeUnique(left: string[], right: string[]): string[] {
  return right.reduce(appendUnique, left);
}

const ASSIGNMENT_SOURCE_STATES: Readonly<Record<WorkerAssignment["role"], TaskState>> = {
  specifier: "SPECIFYING",
  reproduction: "BASELINING",
  implementation: "RUNNING",
  review: "VERIFYING",
  verification: "VERIFYING",
};

const ACTIVE_WORKER_RESULT_STATES: readonly TaskState[] = [
  "SPECIFYING",
  "BASELINING",
  "RUNNING",
  "VERIFYING",
  "INDEPENDENT_REVIEW",
];

function assertAssignmentSourceState(task: Task, role: WorkerAssignment["role"]): void {
  if (task.state !== ASSIGNMENT_SOURCE_STATES[role]) {
    throw new ValidationError(`${role} assignments require ${ASSIGNMENT_SOURCE_STATES[role]}, not ${task.state}`);
  }
}

function assertWorkerResultSourceState(task: Task, outcome: WorkerResult["outcome"]): void {
  if (outcome === "COMPLETED") {
    if (task.state !== "RUNNING" && task.state !== "VERIFYING") {
      throw new ValidationError(`Worker completion results are not allowed from ${task.state}`);
    }
  } else if (!ACTIVE_WORKER_RESULT_STATES.includes(task.state)) {
    throw new ValidationError(`Worker ${outcome.toLowerCase()} results are not allowed from ${task.state}`);
  }
}

function validateWorkerResultEnvelope(result: WorkerResult): void {
  if (result.schemaVersion !== CONTRACT_VERSION) {
    throw new ValidationError("Worker result schemaVersion is not supported");
  }
  if (!Number.isSafeInteger(result.attempt) || result.attempt < 1) {
    throw new ValidationError("Worker result attempt must be a positive integer");
  }
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new ValidationError(`${name} must be a nonempty string`);
  }
  return value;
}

function canonicalStringArrayEqual(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
