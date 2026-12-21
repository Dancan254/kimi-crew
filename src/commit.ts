import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

import {
  CONTRACT_VERSION,
  type Approval,
  type CandidateReference,
  type CommandResult,
  type Evidence,
  type ShipClubEvidence,
  type Task,
} from "./contracts.js";
import { verifyReviewedCandidate, type DeliveryStateProvider } from "./delivery.js";
import { CrewError, ConflictError, PolicyError, ValidationError } from "./errors.js";
import { buildShipClubEvidence, redactEvidence, withEvidenceIntegrity } from "./evidence.js";
import { GitWorktreeManager } from "./git-worktree.js";
import { newId, now, stableHash } from "./ids.js";
import type { AcceptanceCheck } from "./orchestrator.js";
import { ProcessRunner, type CommandExecutor, type ProcessRunOptions } from "./process.js";
import { assertPathAllowed } from "./security.js";
import { validateEvidence } from "./ship-club.js";
import { commandFailed } from "./verification.js";

const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;

export interface CommitAction {
  taskId: string;
  baseSha: string;
  branch: string;
  patchHash: string;
  fingerprint: string;
  changedFiles: readonly string[];
}

export interface CommitRequest {
  taskId: string;
  actor: string;
  message: string;
  acceptanceChecks: readonly AcceptanceCheck[];
  checkTimeoutMs?: number;
}

export interface CommitPersistenceInput {
  previousTask: Task;
  task: Task;
  evidence: readonly Evidence[];
  actor: string;
  message: string;
}

export interface CommitPersistence {
  persistVerifiedCommit(input: CommitPersistenceInput): Promise<Task | void> | Task | void;
}

export interface CommitServiceOptions {
  state: DeliveryStateProvider;
  persistence: CommitPersistence;
  processRunner?: CommandExecutor;
  configuredSecrets?: readonly string[];
}

export interface CommitResult {
  task: Task;
  candidate: CandidateReference;
  headSha: string;
  evidence: readonly Evidence[];
  endgameEvidence: ShipClubEvidence;
}

export function computePatchHash(patch: string): string {
  return stableHash(patch);
}

export function commitActionDigest(action: CommitAction): string {
  return stableHash({
    action: "COMMIT",
    taskId: action.taskId,
    baseSha: action.baseSha,
    branch: action.branch,
    patchHash: action.patchHash,
    fingerprint: action.fingerprint,
    changedFiles: [...action.changedFiles].sort(),
  });
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function verifyCommitApproval(task: Task, approvals: readonly Approval[], action: CommitAction): void {
  const digest = commitActionDigest(action);
  const currentApprovalIds = new Set(task.approvalIds);
  const approved = approvals.some((approval) =>
    approval.schemaVersion === CONTRACT_VERSION &&
    approval.taskId === task.id &&
    currentApprovalIds.has(approval.id) &&
    approval.kind === "COMMIT" &&
    approval.status === "APPROVED" &&
    approval.actionDigest === digest &&
    approval.context.taskId === action.taskId &&
    approval.context.baseSha === action.baseSha &&
    approval.context.branch === action.branch &&
    approval.context.patchHash === action.patchHash &&
    approval.context.fingerprint === action.fingerprint &&
    Array.isArray(approval.context.changedFiles) &&
    sameStrings(
      [...(approval.context.changedFiles as unknown[])].sort() as string[],
      [...action.changedFiles].sort(),
    )
  );
  if (!approved) {
    throw new PolicyError("An approved commit approval for the exact reviewed patch is required");
  }
}

function validateChecks(task: Task, checks: readonly AcceptanceCheck[]): void {
  const criteria = task.specification?.acceptance_criteria;
  if (!Array.isArray(checks) || criteria === undefined || checks.length === 0) {
    throw new ValidationError("Structured acceptance checks are required for every criterion");
  }
  const expected = new Set(criteria.map((criterion) => criterion.id));
  const covered = new Set<string>();
  for (const check of checks) {
    if (!expected.has(check.criterionId)) {
      throw new ValidationError(`Acceptance check references unknown criterion ${check.criterionId}`);
    }
    if (
      check.argv.length === 0 ||
      check.argv[0]?.trim().length === 0 ||
      check.argv.some((part: unknown) => typeof part !== "string" || part.includes("\0"))
    ) {
      throw new ValidationError(`Acceptance check ${check.criterionId} must have a valid argv`);
    }
    covered.add(check.criterionId);
  }
  const missing = [...expected].filter((criterion) => !covered.has(criterion));
  if (missing.length > 0) {
    throw new ValidationError(`Acceptance criteria lack post-commit checks: ${missing.join(", ")}`);
  }
}

function checkCwd(root: string, requested: string | undefined): string {
  const cwd = resolve(root, requested ?? ".");
  const rel = relative(root, cwd);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new PolicyError("Acceptance check cwd must remain inside the candidate worktree");
  }
  return cwd;
}

export class CommitService {
  private readonly state: DeliveryStateProvider;
  private readonly persistence: CommitPersistence;
  private readonly runner: CommandExecutor;
  private readonly configuredSecrets: readonly string[];

  constructor(options: CommitServiceOptions) {
    this.state = options.state;
    this.persistence = options.persistence;
    this.runner = options.processRunner ?? new ProcessRunner();
    this.configuredSecrets = options.configuredSecrets ?? [];
  }

  async commit(request: CommitRequest): Promise<CommitResult> {
    if (request.actor.trim().length === 0 || request.message.trim().length === 0 || request.message.includes("\0")) {
      throw new ValidationError("Commit actor and an explicit non-empty message are required");
    }
    const current = await this.state.loadCurrent(request.taskId);
    const task = current.task;
    if (task.schemaVersion !== CONTRACT_VERSION || task.id !== request.taskId || task.state !== "AWAITING_HUMAN") {
      throw new PolicyError("Commit requires the current task in AWAITING_HUMAN state");
    }
    const candidate = task.candidate;
    if (task.blockers.length > 0) {
      throw new PolicyError("Task blockers must be resolved before commit");
    }
    if (candidate === undefined) {
      throw new PolicyError("A reviewed candidate is required before commit");
    }
    if (candidate.branch === task.repository.defaultBranch) {
      throw new PolicyError("Direct commits to the default branch are not allowed");
    }
    if (candidate.headSha !== candidate.baseSha) {
      throw new PolicyError("CommitService accepts only reviewed uncommitted candidates");
    }
    verifyReviewedCandidate(task, current.evidence, candidate.headSha);
    validateChecks(task, request.acceptanceChecks);

    const action: CommitAction = {
      taskId: task.id,
      baseSha: candidate.baseSha,
      branch: candidate.branch,
      patchHash: candidate.patchHash,
      fingerprint: candidate.fingerprint,
      changedFiles: [...candidate.changedFiles].sort(),
    };
    if (action.changedFiles.length === 0) {
      throw new PolicyError("An empty candidate cannot be committed");
    }
    verifyCommitApproval(task, current.approvals, action);
    for (const path of action.changedFiles) {
      assertPathAllowed(path, task.repository.writablePaths);
    }

    const worktree = await realpath(candidate.worktreePath);
    const topLevel = await this.git(worktree, ["rev-parse", "--show-toplevel"]);
    if (await realpath(topLevel.stdout.trim()) !== worktree) {
      throw new PolicyError("Candidate worktreePath must be the exact Git worktree root");
    }
    const [candidateCommon, repositoryCommon] = await Promise.all([
      this.git(worktree, ["rev-parse", "--git-common-dir"]),
      this.git(task.repository.root, ["rev-parse", "--git-common-dir"]),
    ]);
    if (
      await realpath(resolve(worktree, candidateCommon.stdout.trim())) !==
      await realpath(resolve(task.repository.root, repositoryCommon.stdout.trim()))
    ) {
      throw new PolicyError("Candidate worktree does not belong to the task repository");
    }
    const manager = new GitWorktreeManager(task.repository.root, { runner: this.runner });
    const inspection = await manager.inspect(worktree, candidate.baseSha);
    if (
      inspection.branch !== candidate.branch ||
      inspection.headSha !== candidate.headSha ||
      inspection.fingerprint !== candidate.fingerprint ||
      !sameStrings(inspection.changedFiles, action.changedFiles)
    ) {
      throw new ConflictError("Candidate worktree changed after review");
    }

    const reviewedPatchHash = await manager.patchHash(worktree, candidate.baseSha);
    if (reviewedPatchHash !== candidate.patchHash) {
      throw new ConflictError("Candidate patch hash does not match the approved worktree patch");
    }
    const patch = await this.worktreePatch(worktree, candidate.baseSha, action.changedFiles);
    const beforeStaging = await manager.inspect(worktree, candidate.baseSha);
    if (beforeStaging.fingerprint !== candidate.fingerprint) {
      throw new ConflictError("Candidate changed during pre-commit inspection");
    }

    await this.git(worktree, ["add", "-A", "--", ...action.changedFiles]);
    const staged = await this.git(worktree, [
      "diff",
      "--cached",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      candidate.baseSha,
      "--",
    ]);
    if (staged.stdout !== patch) {
      throw new ConflictError("Staging changed the approved patch");
    }
    const stagedWorktreePatch = await this.worktreePatch(worktree, candidate.baseSha, action.changedFiles);
    if (stagedWorktreePatch !== patch) {
      throw new ConflictError("Worktree changed while staging the approved patch");
    }

    await this.git(worktree, ["commit", "-m", request.message]);
    const headResult = await this.git(worktree, ["rev-parse", "HEAD"]);
    const headSha = headResult.stdout.trim();
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(headSha)) {
      throw new CrewError("Git returned an invalid commit SHA", "INVALID_GIT_SHA", "verification");
    }
    const committedPatch = await this.git(worktree, [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      candidate.baseSha,
      headSha,
      "--",
    ]);
    if (committedPatch.stdout !== patch) {
      throw new ConflictError("Committed patch is not byte-identical to the reviewed patch");
    }

    const observed = await this.runAcceptanceChecks(worktree, headSha, request);
    if (observed.some((item) => commandFailed(item.command!))) {
      throw new CrewError("Post-commit acceptance checks failed", "ACCEPTANCE_CHECK_FAILED", "verification");
    }
    const afterChecks = await manager.inspect(worktree, candidate.baseSha);
    if (
      afterChecks.branch !== candidate.branch ||
      afterChecks.headSha !== headSha ||
      afterChecks.dirty ||
      !sameStrings(afterChecks.changedFiles, action.changedFiles)
    ) {
      throw new ConflictError("Acceptance checks mutated the committed candidate");
    }
    const patchAfterChecks = await this.git(worktree, [
      "diff",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      candidate.baseSha,
      headSha,
      "--",
    ]);
    if (patchAfterChecks.stdout !== patch) {
      throw new ConflictError("Committed patch changed during acceptance checks");
    }

    const priorReview = current.evidence.filter((item) =>
      item.classification === "REVIEWER_FINDING" &&
      item.criterionId === undefined &&
      item.result === "PASSED" &&
      item.environment.candidateSha === candidate.headSha
    );
    const review = priorReview.map((item) => withEvidenceIntegrity({
      ...item,
      id: newId("evidence"),
      timestamp: now(),
      environment: { ...item.environment, candidateSha: headSha, phase: "candidate" },
      summary: `${item.summary} (revalidated byte-identical commit ${headSha})`,
    }));
    if (review.length === 0) {
      throw new PolicyError("Prior independent review could not be rebound to the committed candidate");
    }
    const unchanged = current.evidence.filter((item) =>
      isBaseline(item) ||
      (item.classification !== "OBSERVED_COMMAND" && item.classification !== "REVIEWER_FINDING")
    );
    const persistedEvidence = [...unchanged, ...observed, ...review];
    const refreshedEvidence = buildShipClubEvidence(
      task.specification!,
      [...observed, ...review],
      { configuredValues: this.configuredSecrets },
    );
    refreshedEvidence.checks = observed.map((item) => ({
      command: JSON.stringify(item.command!.argv),
      status: "passed",
      exit_code: 0,
      summary: item.summary,
    }));
    refreshedEvidence.status = refreshedEvidence.criteria.every((criterion) => criterion.status === "verified") &&
      refreshedEvidence.review.status === "clean"
      ? "verified"
      : "in_progress";
    if (task.endgameEvidence?.baseline !== undefined) {
      refreshedEvidence.baseline = task.endgameEvidence.baseline;
    }
    const endgameEvidence = validateEvidence(refreshedEvidence, task.specification!);
    if (endgameEvidence.status !== "verified") {
      throw new CrewError("Refreshed endgame evidence is not verified", "EVIDENCE_NOT_VERIFIED", "verification");
    }

    const updatedCandidate: CandidateReference = {
      ...candidate,
      headSha,
      fingerprint: afterChecks.fingerprint,
      changedFiles: [...action.changedFiles],
    };
    const updatedTask: Task = {
      ...task,
      candidate: updatedCandidate,
      endgameEvidence,
      evidenceIds: persistedEvidence.map((item) => item.id),
    };
    const persisted = await this.persistence.persistVerifiedCommit({
      previousTask: task,
      task: updatedTask,
      evidence: persistedEvidence,
      actor: request.actor,
      message: request.message,
    });
    return {
      task: persisted || updatedTask,
      candidate: updatedCandidate,
      headSha,
      evidence: persistedEvidence,
      endgameEvidence,
    };
  }

  private async worktreePatch(root: string, baseSha: string, paths: readonly string[]): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "kimi-crew-commit-index-"));
    const indexFile = join(directory, "index");
    try {
      await this.git(root, ["read-tree", baseSha], { GIT_INDEX_FILE: indexFile });
      await this.git(root, ["add", "-A", "--", ...paths], { GIT_INDEX_FILE: indexFile });
      const patch = await this.git(root, [
        "diff",
        "--cached",
        "--binary",
        "--full-index",
        "--no-ext-diff",
        baseSha,
        "--",
      ], { GIT_INDEX_FILE: indexFile });
      return patch.stdout;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  private async runAcceptanceChecks(
    root: string,
    headSha: string,
    request: CommitRequest,
  ): Promise<Evidence[]> {
    const evidence: Evidence[] = [];
    for (const check of request.acceptanceChecks) {
      const options: ProcessRunOptions = {
        cwd: checkCwd(root, check.cwd),
        timeoutMs: check.timeoutMs ?? request.checkTimeoutMs ?? 120_000,
      };
      if (check.env !== undefined) options.env = check.env;
      if (check.redactions !== undefined) options.redactions = check.redactions;
      const command = await this.runner.run(check.argv, options);
      const redacted = command.stdout.includes("[REDACTED]") || command.stderr.includes("[REDACTED]");
      const record: Evidence = {
        schemaVersion: CONTRACT_VERSION,
        id: newId("evidence"),
        taskId: request.taskId,
        criterionId: check.criterionId,
        classification: "OBSERVED_COMMAND",
        source: "commit-verification",
        timestamp: now(),
        environment: { candidateSha: headSha, phase: "candidate" },
        artifactReference: root,
        result: commandFailed(command) ? "FAILED" : "PASSED",
        limitations: command.timedOut ? ["Command timed out"] : [],
        redactionStatus: redacted ? "REDACTED" : "NOT_REQUIRED",
        command,
        summary: `Post-commit ${JSON.stringify(command.argv)} exited ${command.exitCode}`,
      };
      evidence.push(withEvidenceIntegrity(redactEvidence(record, this.configuredSecrets)));
    }
    return evidence;
  }

  private async git(
    cwd: string,
    args: readonly string[],
    environment?: NodeJS.ProcessEnv,
  ): Promise<CommandResult> {
    const result = await this.runner.run(["git", ...args], {
      cwd,
      ...(environment === undefined ? {} : { env: environment }),
      maxOutputBytes: GIT_OUTPUT_LIMIT,
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new CrewError(`git ${args[0] ?? "command"} failed: ${detail}`, "GIT_COMMAND_FAILED", "tool");
    }
    return result;
  }
}

function isBaseline(item: Evidence): boolean {
  return item.classification === "OBSERVED_COMMAND" &&
    (item.source === "baseline" || item.environment.phase === "baseline");
}
