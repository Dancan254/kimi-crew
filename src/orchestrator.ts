import { isAbsolute, relative, resolve } from "node:path";
import {
  CONTRACT_VERSION,
  type AcceptanceCriterion,
  type CommandResult,
  type Evidence,
  type ShipClubEvidence,
  type Task,
  type WorkerActivityUpdate,
  type WorkerAssignment,
  type WorkerResult,
} from "./contracts.js";
import { CrewError, PolicyError, ValidationError } from "./errors.js";
import { buildShipClubEvidence, redactEvidence, withEvidenceIntegrity } from "./evidence.js";
import { GitWorktreeManager, type WorktreeHandle, type WorktreeInspection } from "./git-worktree.js";
import { newId, now } from "./ids.js";
import { ProcessRunner, type CommandExecutor, type ProcessRunOptions, type Redaction } from "./process.js";
import { assertPathAllowed, isPathAllowed } from "./security.js";
import { assertSpecificationUnchanged, validateEvidence } from "./ship-club.js";
import type { ShipClubEndgameGate, ShipClubEndgameResult } from "./ship-club-endgame.js";
import { commandFailed, executedZeroTests } from "./verification.js";
import type { WorkerAdapter } from "./worker.js";

export interface AcceptanceCheck {
  criterionId: AcceptanceCriterion["id"];
  argv: readonly string[];
  cwd?: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  redactions?: readonly Redaction[];
}

export interface OrchestrationRequest {
  task: Task;
  kind: "bug" | "feature";
  attempt: number;
  acceptanceChecks: readonly AcceptanceCheck[];
  workerTimeoutMs?: number;
  verificationTimeoutMs?: number;
  worktreeParentDirectory?: string;
  protectedPaths?: readonly string[];
  maxImplementationReworks?: 0 | 1;
}

export interface OrchestratorOptions {
  worker: WorkerAdapter;
  reviewer: WorkerAdapter;
  processRunner?: CommandExecutor;
  worktreeManager?: GitWorktreeManager;
  endgame?: ShipClubEndgameGate;
  onWorkerActivity?: (assignment: WorkerAssignment, update: WorkerActivityUpdate) => void;
}

export interface OrchestrationResult {
  state: "AWAITING_HUMAN";
  taskId: string;
  attempt: number;
  baseSha: string;
  candidateSha: string;
  candidateFingerprint: string;
  patchHash: string;
  worktree: WorktreeHandle;
  changedFiles: string[];
  baseline: CommandResult[];
  verification: CommandResult[];
  workerResult: WorkerResult;
  reviewResult: WorkerResult;
  evidence: Evidence[];
  endgameEvidence: ShipClubEvidence;
}

export class Orchestrator {
  private readonly worker: WorkerAdapter;
  private readonly reviewer: WorkerAdapter;
  private readonly runner: CommandExecutor;
  private readonly suppliedWorktreeManager?: GitWorktreeManager;
  private readonly endgame?: ShipClubEndgameGate;
  private readonly onWorkerActivity?: (assignment: WorkerAssignment, update: WorkerActivityUpdate) => void;

  constructor(options: OrchestratorOptions) {
    if (!options.worker.identity.trim() || !options.reviewer.identity.trim()) {
      throw new ValidationError("Worker and reviewer identities are required");
    }
    if (options.worker.identity === options.reviewer.identity) {
      throw new PolicyError("Reviewer identity must be independent of worker identity");
    }
    this.worker = options.worker;
    this.reviewer = options.reviewer;
    this.runner = options.processRunner ?? new ProcessRunner();
    if (options.worktreeManager) this.suppliedWorktreeManager = options.worktreeManager;
    if (options.endgame) this.endgame = options.endgame;
    if (options.onWorkerActivity) this.onWorkerActivity = options.onWorkerActivity;
  }

  async run(request: OrchestrationRequest): Promise<OrchestrationResult> {
    const { task } = request;
    if (task.state !== "READY" && task.state !== "BASELINING" && task.state !== "RUNNING") {
      throw new ValidationError("Task state must be READY, BASELINING, or RUNNING before orchestration");
    }
    if (!Number.isSafeInteger(request.attempt) || request.attempt < 1) {
      throw new ValidationError("Attempt must be a positive integer");
    }
    const specification = task.specification;
    if (!specification || !task.approvedSpecificationHash) {
      throw new ValidationError("An approved specification is required before orchestration");
    }
    assertSpecificationUnchanged(specification, task.approvedSpecificationHash);
    validateAcceptanceChecks(specification.acceptance_criteria, request.acceptanceChecks);

    const worktrees = this.suppliedWorktreeManager ?? new GitWorktreeManager(task.repository.root, { runner: this.runner });
    if (resolve(worktrees.repositoryRoot) !== resolve(task.repository.root)) {
      throw new ValidationError("Worktree manager repository does not match task repository scope");
    }
    const base = await worktrees.resolveBase(task.repository.defaultBranch);
    const rootBefore = await worktrees.inspect(base.repositoryRoot, base.sha);
    if (rootBefore.headSha !== base.sha) {
      throw new ValidationError("Repository root HEAD does not match the task default branch");
    }

    const baseline = await this.runChecks(request.acceptanceChecks, base.repositoryRoot, request.verificationTimeoutMs);
    if (request.kind === "bug" && !baseline.some((command) => commandFailed(command) && !executedZeroTests(command))) {
      throw new CrewError(
        "Bug tasks require at least one observed failing baseline acceptance check",
        "BUG_REPRODUCTION_REQUIRED",
        "verification",
      );
    }

    const worktree = await worktrees.create({
      taskId: task.id,
      attempt: request.attempt,
      baseSha: base.sha,
      ...(request.worktreeParentDirectory ? { parentDirectory: request.worktreeParentDirectory } : {}),
    });
    const timeoutMs = request.workerTimeoutMs ?? 300_000;
    const assignment = makeAssignment(task, request.attempt, "implementation", worktree, timeoutMs);
    let workerResult = await this.runWorker(this.worker, assignment);
    validateWorkerResult(workerResult, assignment);
    assertWorkerCompleted(workerResult);

    let candidate = await worktrees.inspect(worktree.path, base.sha);
    if (candidate.headSha !== base.sha) {
      throw new PolicyError("Candidate commits require human approval after verification");
    }
    assertCandidateScope(candidate.changedFiles, task.repository.writablePaths, request.protectedPaths ?? []);
    assertCandidateStable(candidate, worktree.branch, candidate.headSha, candidate.fingerprint);
    let verification = await this.runChecks(request.acceptanceChecks, worktree.path, request.verificationTimeoutMs);
    let afterVerification = await worktrees.inspect(worktree.path, base.sha);
    assertCandidateStable(afterVerification, worktree.branch, candidate.headSha, candidate.fingerprint);
    if (verification.some(commandFailed) && request.maxImplementationReworks === 1) {
      const failedChecks = verification.filter(commandFailed);
      this.observeWorker(assignment, {
        kind: "VERIFICATION",
        summary: "Independent acceptance checks failed; one bounded implementation rework is allowed",
        detail: failedChecks.map((command) => `${command.argv.join(" ")} exited ${command.exitCode}`).join("\n"),
      });
      const reworkTimeoutMs = Math.min(timeoutMs, 180_000);
      const reworkAssignment: WorkerAssignment = {
        ...assignment,
        objective: "Correct the existing implementation so every approved independent acceptance check passes. Do not change the specification or acceptance commands.",
        inputContext: [
          ...assignment.inputContext,
          "Work already exists in this worktree. Preserve valid edits and make only the bounded correction.",
          ...failedChecks.map((command, index) => `Failed independent check ${index + 1}: ${command.argv.join(" ")} exited ${command.exitCode}`),
        ],
        timeoutMs: reworkTimeoutMs,
        budget: { ...assignment.budget, maxRuntimeMs: reworkTimeoutMs, maxRetries: 0 },
      };
      workerResult = await this.runWorker(this.worker, reworkAssignment);
      validateWorkerResult(workerResult, reworkAssignment);
      assertWorkerCompleted(workerResult);
      candidate = await worktrees.inspect(worktree.path, base.sha);
      assertCandidateScope(candidate.changedFiles, task.repository.writablePaths, request.protectedPaths ?? []);
      assertCandidateStable(candidate, worktree.branch, candidate.headSha, candidate.fingerprint);
      verification = await this.runChecks(request.acceptanceChecks, worktree.path, request.verificationTimeoutMs);
      afterVerification = await worktrees.inspect(worktree.path, base.sha);
      assertCandidateStable(afterVerification, worktree.branch, candidate.headSha, candidate.fingerprint);
    }
    if (verification.some(executedZeroTests)) {
      throw new CrewError("One or more acceptance commands executed zero tests", "ACCEPTANCE_CHECK_RAN_ZERO_TESTS", "verification");
    }
    if (verification.some(commandFailed)) {
      throw new CrewError("One or more independent acceptance checks failed", "ACCEPTANCE_CHECK_FAILED", "verification");
    }
    this.observeWorker(assignment, { kind: "VERIFICATION", summary: "Independent acceptance checks passed" });

    const reviewAssignment = makeAssignment(task, request.attempt, "review", worktree, timeoutMs, assignment.id);
    reviewAssignment.inputContext.push(
      `Candidate SHA: ${candidate.headSha}`,
      `Changed files: ${candidate.changedFiles.join(", ") || "none"}`,
    );
    const reviewResult = await this.runWorker(this.reviewer, reviewAssignment);
    validateWorkerResult(reviewResult, reviewAssignment);
    const afterReview = await worktrees.inspect(worktree.path, base.sha);
    assertCandidateStable(afterReview, worktree.branch, candidate.headSha, candidate.fingerprint);
    if (reviewResult.outcome !== "COMPLETED" || reviewResult.blockers.length > 0) {
      this.observeWorker(reviewAssignment, {
        kind: "FAILED",
        summary: "Independent reviewer requested changes or could not complete",
        detail: [reviewResult.summary, ...reviewResult.blockers].filter(Boolean).join("\n"),
      });
      throw new CrewError("Independent reviewer did not return a clean result", "REVIEW_NOT_CLEAN", "verification");
    }

    const rootAfter = await worktrees.inspect(base.repositoryRoot, base.sha);
    if (rootAfter.headSha !== base.sha || rootAfter.fingerprint !== rootBefore.fingerprint) {
      throw new CrewError("Default branch working tree changed during orchestration", "DEFAULT_BRANCH_MUTATED", "policy");
    }

    const evidence = buildEvidence({
      taskId: task.id,
      candidateSha: candidate.headSha,
      workerIdentity: this.worker.identity,
      reviewerIdentity: this.reviewer.identity,
      workerResult,
      reviewResult,
      checks: request.acceptanceChecks,
      baseline,
      verification,
      worktreePath: worktree.path,
    });
    const finalCheckEvidence = verification.map((command) => {
      const record = commandEvidence(task.id, undefined, command, "orchestrator", "OBSERVED_COMMAND", "candidate", candidate.headSha);
      return withEvidenceIntegrity(redactEvidence(record));
    });
    const currentEvidence = [
      ...evidence.filter((record) => record.environment.phase !== "baseline"),
      ...finalCheckEvidence,
    ];
    const derived = buildShipClubEvidence(specification, currentEvidence, {
      independentReviewSources: [`reviewer:${this.reviewer.identity}`],
    });
    if (derived.status !== "verified") {
      throw new CrewError("Verified Endgame evidence could not be derived", "ENDGAME_NOT_VERIFIED", "verification");
    }
    const historicalBaseline = evidence
      .filter((record) => record.environment.phase === "baseline" && record.command !== undefined)
      .map((record) => record.command!);
    let endgameEvidence = validateEvidence({
      ...derived,
      baseline: historicalBaseline.map((command) => ({
        command: JSON.stringify(command.argv),
        status: commandFailed(command) ? "failed" : "passed",
        exit_code: commandFailed(command) && command.exitCode === 0 ? 124 : command.exitCode,
        summary: command.stdout.trim() || command.stderr.trim() || `Command exited ${command.exitCode}`,
      })),
    }, specification);
    if (this.endgame) {
      const endgameAssignment = makeAssignment(task, request.attempt, "verification", worktree, timeoutMs, assignment.id);
      this.observeWorker(endgameAssignment, { kind: "REGISTERED", summary: "Real Ship Club Endgame started" });
      let verifiedByShipClub: ShipClubEndgameResult;
      try {
        verifiedByShipClub = await this.endgame.run({
          assignment: endgameAssignment,
          specification,
          observedEvidence: endgameEvidence,
        }, {
          onActivity: (update) => this.observeWorker(endgameAssignment, update),
        });
      } catch (error) {
        this.observeWorker(endgameAssignment, {
          kind: "FAILED",
          summary: "Real Ship Club Endgame failed",
          detail: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
      validateWorkerResult(verifiedByShipClub.workerResult, endgameAssignment);
      assertWorkerCompleted(verifiedByShipClub.workerResult);
      const afterEndgame = await worktrees.inspect(worktree.path, base.sha);
      assertCandidateStable(afterEndgame, worktree.branch, candidate.headSha, candidate.fingerprint);
      endgameEvidence = validateEvidence({
        ...verifiedByShipClub.evidence,
        checks: endgameEvidence.checks,
        ...(endgameEvidence.baseline ? { baseline: endgameEvidence.baseline } : {}),
        limitations: [...new Set([
          ...(verifiedByShipClub.evidence.limitations ?? []),
          "Kimi Crew independently reran and retained the approved acceptance checks; the real Ship Club evidence artifact is stored separately.",
        ])],
      }, specification);
      evidence.push(withEvidenceIntegrity(redactEvidence({
        schemaVersion: CONTRACT_VERSION,
        id: newId("evidence"),
        taskId: task.id,
        classification: "REVIEWER_FINDING",
        source: `reviewer:${this.endgame.identity}`,
        timestamp: now(),
        environment: {
          worktree: worktree.path,
          candidateInspection: "clean",
          phase: "endgame",
          candidateSha: candidate.headSha,
          shipClubVersion: verifiedByShipClub.pluginVersion,
        },
        artifactReference: verifiedByShipClub.artifactDirectory,
        result: "PASSED",
        limitations: verifiedByShipClub.workerResult.limitations,
        redactionStatus: "NOT_REQUIRED",
        summary: `Ship Club ${verifiedByShipClub.pluginVersion} Endgame returned verified`,
      })));
      this.observeWorker(endgameAssignment, { kind: "VERIFICATION", summary: "Real Ship Club Endgame returned verified" });
    }
    const patchHash = await worktrees.patchHash(worktree.path, base.sha);
    const finalCandidate = await worktrees.inspect(worktree.path, base.sha);
    assertCandidateStable(finalCandidate, worktree.branch, candidate.headSha, afterReview.fingerprint);
    const candidateFingerprint = finalCandidate.fingerprint;
    return {
      state: "AWAITING_HUMAN",
      taskId: task.id,
      attempt: request.attempt,
      baseSha: base.sha,
      candidateSha: finalCandidate.headSha,
      candidateFingerprint,
      patchHash,
      worktree,
      changedFiles: finalCandidate.changedFiles,
      baseline,
      verification,
      workerResult,
      reviewResult,
      evidence,
      endgameEvidence,
    };
  }

  private async runWorker(adapter: WorkerAdapter, assignment: WorkerAssignment): Promise<WorkerResult> {
    this.observeWorker(assignment, {
      kind: "REGISTERED",
      summary: `${assignment.role.charAt(0).toUpperCase() + assignment.role.slice(1)} worker started`,
    });
    try {
      return await adapter.run(assignment, {
        onActivity: (update) => this.observeWorker(assignment, update),
      });
    } catch (error) {
      this.observeWorker(assignment, {
        kind: "FAILED",
        summary: `${assignment.role.charAt(0).toUpperCase() + assignment.role.slice(1)} worker failed`,
        detail: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  private observeWorker(assignment: WorkerAssignment, update: WorkerActivityUpdate): void {
    this.onWorkerActivity?.(assignment, update);
  }

  private async runChecks(
    checks: readonly AcceptanceCheck[],
    root: string,
    defaultTimeoutMs = 120_000,
  ): Promise<CommandResult[]> {
    const results: CommandResult[] = [];
    for (const check of checks) {
      const cwd = checkCwd(root, check.cwd);
      const options: ProcessRunOptions = {
        cwd,
        timeoutMs: check.timeoutMs ?? defaultTimeoutMs,
      };
      if (check.env) options.env = check.env;
      if (check.redactions) options.redactions = check.redactions;
      results.push(await this.runner.run(check.argv, options));
    }
    return results;
  }
}

function validateAcceptanceChecks(
  criteria: readonly AcceptanceCriterion[],
  checks: readonly AcceptanceCheck[],
): void {
  if (checks.length === 0) throw new ValidationError("At least one structured acceptance check is required");
  const criterionIds = new Set(criteria.map((criterion) => criterion.id));
  const covered = new Set<string>();
  for (const check of checks) {
    if (!criterionIds.has(check.criterionId)) {
      throw new ValidationError(`Acceptance check references unknown criterion ${check.criterionId}`);
    }
    if (check.argv.length === 0 || !check.argv[0]?.trim() || check.argv.some((part) => typeof part !== "string" || part.includes("\0"))) {
      throw new ValidationError(`Acceptance check ${check.criterionId} must be a non-empty argv array`);
    }
    covered.add(check.criterionId);
  }
  const missing = [...criterionIds].filter((id) => !covered.has(id));
  if (missing.length > 0) {
    throw new ValidationError(`Acceptance criteria lack independent checks: ${missing.join(", ")}`);
  }
}

function validateWorkerResult(result: WorkerResult, assignment: WorkerAssignment): void {
  if (!result || typeof result !== "object") throw new ValidationError("WorkerResult must be an object");
  if (
    result.schemaVersion !== CONTRACT_VERSION
    || result.assignmentId !== assignment.id
    || result.taskId !== assignment.taskId
    || result.attempt !== assignment.attempt
  ) {
    throw new ValidationError("WorkerResult does not match its task, assignment, attempt, or schema version");
  }
  const arrays = [result.claims, result.observations, result.changedFiles, result.verification, result.blockers, result.limitations];
  if (
    !["COMPLETED", "BLOCKED", "FAILED"].includes(result.outcome)
    || arrays.some((value) => !Array.isArray(value))
    || typeof result.summary !== "string"
  ) {
    throw new ValidationError("WorkerResult has an invalid structure");
  }
}

function makeAssignment(
  task: Task,
  attempt: number,
  role: "implementation" | "review" | "verification",
  worktree: WorktreeHandle,
  timeoutMs: number,
  implementationAssignmentId?: string,
): WorkerAssignment {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: newId(role),
    taskId: task.id,
    attempt,
    role,
    objective: role === "review"
      ? `Independently review: ${task.objective}`
      : role === "verification" ? `Run Ship Club Endgame: ${task.objective}` : task.objective,
    inputContext: [
      `Specification: ${task.specification!.id}`,
      `Base SHA: ${worktree.baseSha}`,
      ...(implementationAssignmentId ? [`Implementation assignment: ${implementationAssignmentId}`] : []),
    ],
    excludedContext: ["Worker claims and worker-reported verification are informational only"],
    writableScope: role === "implementation" ? [...task.repository.writablePaths] : [],
    requiredSkills: [...(task.specification!.skill_preferences?.prefer ?? [])],
    allowedTools: role === "implementation" ? ["process", "git"] : ["read-only"],
    approvalPolicy: "No automatic commit, push, pull request, merge, or deployment",
    budget: { maxWorkers: 1, maxRuntimeMs: timeoutMs, maxRetries: 0 },
    timeoutMs,
    worktreePath: worktree.path,
    branch: worktree.branch,
    status: "RUNNING",
  };
}

function assertCandidateScope(
  changedFiles: readonly string[],
  writablePaths: readonly string[],
  protectedPaths: readonly string[],
): void {
  for (const path of changedFiles) {
    assertPathAllowed(path, { writablePaths });
    if (protectedPaths.length > 0 && isPathAllowed(path, { writablePaths: protectedPaths })) {
      throw new PolicyError(`Candidate modifies a protected specification or acceptance-test path: ${path}`);
    }
  }
}

function assertCandidateStable(
  inspection: WorktreeInspection,
  expectedBranch: string,
  expectedSha: string,
  expectedFingerprint: string,
): void {
  if (inspection.branch !== expectedBranch || inspection.headSha !== expectedSha) {
    throw new CrewError("Candidate SHA or branch became stale during orchestration", "STALE_CANDIDATE", "conflict");
  }
  if (inspection.fingerprint !== expectedFingerprint) {
    throw new CrewError("Candidate files changed after verification began", "DIRTY_REVIEWER_MUTATION", "policy");
  }
}

function assertWorkerCompleted(result: WorkerResult): void {
  if (result.outcome !== "COMPLETED" || result.blockers.length > 0) {
    throw new CrewError("Worker did not complete its assignment", "WORKER_NOT_COMPLETED", "worker_crash");
  }
}

function checkCwd(root: string, requested: string | undefined): string {
  const cwd = resolve(root, requested ?? ".");
  const rel = relative(root, cwd);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new PolicyError("Acceptance check cwd must remain inside the repository or worktree");
  }
  return cwd;
}

interface EvidenceInput {
  taskId: string;
  candidateSha: string;
  workerIdentity: string;
  reviewerIdentity: string;
  workerResult: WorkerResult;
  reviewResult: WorkerResult;
  checks: readonly AcceptanceCheck[];
  baseline: readonly CommandResult[];
  verification: readonly CommandResult[];
  worktreePath: string;
}

function buildEvidence(input: EvidenceInput): Evidence[] {
  const evidence: Evidence[] = [];
  input.baseline.forEach((command, index) => {
    evidence.push(commandEvidence(input.taskId, input.checks[index]!, command, "baseline", "OBSERVED_COMMAND", "baseline"));
  });
  evidence.push({
    schemaVersion: CONTRACT_VERSION,
    id: newId("evidence"),
    taskId: input.taskId,
    classification: "AGENT_CLAIM",
    source: `worker:${input.workerIdentity}`,
    timestamp: now(),
    environment: { worktree: input.worktreePath, phase: "candidate", candidateSha: input.candidateSha },
    artifactReference: input.worktreePath,
    result: "INFORMATIONAL",
    limitations: input.workerResult.limitations,
    redactionStatus: "NOT_REQUIRED",
    summary: input.workerResult.summary || input.workerResult.claims.join("; "),
  });
  input.workerResult.verification.forEach((command) => {
    evidence.push(commandEvidence(input.taskId, undefined, command, `worker:${input.workerIdentity}`, "AGENT_CLAIM", "candidate", input.candidateSha));
  });
  input.verification.forEach((command, index) => {
    evidence.push(commandEvidence(input.taskId, input.checks[index]!, command, "orchestrator", "OBSERVED_COMMAND", "candidate", input.candidateSha));
  });
  evidence.push({
    schemaVersion: CONTRACT_VERSION,
    id: newId("evidence"),
    taskId: input.taskId,
    classification: "REVIEWER_FINDING",
    source: `reviewer:${input.reviewerIdentity}`,
    timestamp: now(),
    environment: { worktree: input.worktreePath, candidateInspection: "clean", phase: "review", candidateSha: input.candidateSha },
    artifactReference: input.worktreePath,
    result: "PASSED",
    limitations: input.reviewResult.limitations,
    redactionStatus: "NOT_REQUIRED",
    summary: input.reviewResult.summary || "Independent review returned no blockers",
  });
  return evidence.map((record) => withEvidenceIntegrity(redactEvidence(record)));
}

function commandEvidence(
  taskId: string,
  check: AcceptanceCheck | undefined,
  command: CommandResult,
  source: string,
  classification: Evidence["classification"],
  phase: "baseline" | "candidate",
  candidateSha?: string,
): Evidence {
  const informational = classification === "AGENT_CLAIM";
  const redacted = command.stdout.includes("[REDACTED]") || command.stderr.includes("[REDACTED]");
  return {
    schemaVersion: CONTRACT_VERSION,
    id: newId("evidence"),
    taskId,
    ...(check ? { criterionId: check.criterionId } : {}),
    classification,
    source,
    timestamp: now(),
    environment: { cwd: command.cwd, phase, ...(candidateSha ? { candidateSha } : {}) },
    result: informational ? "INFORMATIONAL" : commandFailed(command) ? "FAILED" : "PASSED",
    limitations: command.timedOut ? ["Command timed out"] : [],
    redactionStatus: redacted ? "REDACTED" : "NOT_REQUIRED",
    command,
    summary: `${source}: ${JSON.stringify(command.argv)} exited ${command.exitCode}`,
  };
}
