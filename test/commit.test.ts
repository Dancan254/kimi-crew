import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";

import {
  CommitService,
  commitActionDigest,
  type CommitAction,
  type CommitPersistence,
  type CommitPersistenceInput,
  type CommitRequest,
} from "../src/commit.js";
import {
  CONTRACT_VERSION,
  type Approval,
  type CommandResult,
  type Evidence,
  type ShipClubEvidence,
  type Task,
} from "../src/contracts.js";
import type { VerifiedDeliveryState } from "../src/delivery.js";
import { verifyEvidenceIntegrity, withEvidenceIntegrity } from "../src/evidence.js";
import { GitWorktreeManager } from "../src/git-worktree.js";
import { stableHash } from "../src/ids.js";

const execute = promisify(execFile);
const OTHER_SHA = "b".repeat(40);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

async function patch(root: string, worktree: string, baseSha: string, paths: string[]): Promise<string> {
  const directory = await mkdtemp(join(root, "test-index-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, "index") };
    await execute("git", ["read-tree", baseSha], { cwd: worktree, env });
    await execute("git", ["add", "-A", "--", ...paths], { cwd: worktree, env });
    const { stdout } = await execute("git", [
      "diff",
      "--cached",
      "--binary",
      "--full-index",
      "--no-ext-diff",
      baseSha,
      "--",
    ], { cwd: worktree, env });
    return stdout;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function command(exitCode = 0): CommandResult {
  return {
    argv: ["node", "-e", "process.exit(0)"],
    cwd: "/candidate",
    exitCode,
    stdout: "passed",
    stderr: "",
    startedAt: "2026-01-01T00:30:00.000Z",
    durationMs: 1,
    timedOut: false,
  };
}

function endgame(): ShipClubEvidence {
  return {
    schema_version: "1.0",
    spec_id: "SPEC-1",
    status: "verified",
    criteria: [{
      id: "AC-1",
      status: "verified",
      evidence: [{ type: "command", summary: "Candidate check passed", reference: "evidence_test" }],
    }],
    checks: [{ command: "candidate-check", status: "passed", exit_code: 0 }],
    review: { status: "clean", findings: [] },
  };
}

function evidence(taskId: string, candidateSha: string): Evidence[] {
  return [
    withEvidenceIntegrity({
      schemaVersion: CONTRACT_VERSION,
      id: "evidence_test",
      taskId,
      criterionId: "AC-1",
      classification: "OBSERVED_COMMAND",
      source: "orchestrator",
      timestamp: "2026-01-01T00:30:00.000Z",
      environment: { candidateSha, phase: "candidate" },
      result: "PASSED",
      limitations: [],
      redactionStatus: "NOT_REQUIRED",
      command: command(),
      summary: "Reviewed candidate check passed",
    }),
    withEvidenceIntegrity({
      schemaVersion: CONTRACT_VERSION,
      id: "evidence_review",
      taskId,
      classification: "REVIEWER_FINDING",
      source: "reviewer:independent",
      timestamp: "2026-01-01T00:45:00.000Z",
      environment: { candidateSha, phase: "candidate", candidateInspection: "clean" },
      result: "PASSED",
      limitations: [],
      redactionStatus: "NOT_REQUIRED",
      summary: "Independent review is clean",
    }),
  ];
}

function approval(task: Task, overrides: Partial<Approval> = {}): Approval {
  const candidate = task.candidate!;
  const action: CommitAction = {
    taskId: task.id,
    baseSha: candidate.baseSha,
    branch: candidate.branch,
    patchHash: candidate.patchHash,
    fingerprint: candidate.fingerprint,
    changedFiles: candidate.changedFiles,
  };
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "approval_commit",
    taskId: task.id,
    kind: "COMMIT",
    actionDigest: commitActionDigest(action),
    context: {
      taskId: action.taskId,
      baseSha: action.baseSha,
      branch: action.branch,
      patchHash: action.patchHash,
      fingerprint: action.fingerprint,
      changedFiles: [...action.changedFiles],
    },
    status: "APPROVED",
    requestedBy: "worker",
    requestedAt: "2026-01-01T00:50:00.000Z",
    decidedBy: "human",
    decidedAt: "2026-01-01T00:55:00.000Z",
    ...overrides,
  };
}

class FakePersistence implements CommitPersistence {
  input: CommitPersistenceInput | undefined;

  persistVerifiedCommit(input: CommitPersistenceInput): Task {
    this.input = structuredClone(input);
    return { ...input.task, version: input.previousTask.version + 1 };
  }
}

interface Fixture {
  state: VerifiedDeliveryState;
  persistence: FakePersistence;
  service: CommitService;
  request: CommitRequest;
  repository: string;
  worktree: string;
  baseSha: string;
  reviewedPatch: string;
  reviewedPatchHash: string;
}

async function fixture(t: TestContext): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "kimi-crew-commit-test-"));
  t.after(async () => rm(root, { recursive: true, force: true }));
  const repository = join(root, "repository");
  await mkdir(repository);
  await git(repository, "init", "-b", "main");
  await git(repository, "config", "user.email", "crew-test@example.invalid");
  await git(repository, "config", "user.name", "Crew Test");
  await writeFile(join(repository, "tracked.txt"), "base\n");
  await git(repository, "add", "tracked.txt");
  await git(repository, "commit", "-m", "test: base");
  const baseSha = await git(repository, "rev-parse", "HEAD");

  const manager = new GitWorktreeManager(repository);
  const handle = await manager.create({
    taskId: "task_1",
    attempt: 1,
    parentDirectory: join(root, "worktrees"),
  });
  await writeFile(join(handle.path, "tracked.txt"), "reviewed change\n");
  await writeFile(join(handle.path, "feature.txt"), "new reviewed file\n");
  const inspection = await manager.inspect(handle.path, baseSha);
  const reviewedPatch = await patch(root, handle.path, baseSha, inspection.changedFiles);
  const reviewedPatchHash = await manager.patchHash(handle.path, baseSha);
  const specification: NonNullable<Task["specification"]> = {
    schema_version: "1.0",
    id: "SPEC-1",
    title: "Exact commit",
    problem: "Reviewed changes are uncommitted",
    outcome: "Only the identical patch is committed",
    acceptance_criteria: [{ id: "AC-1", statement: "The check passes", verification: ["node check"] }],
  };
  const task: Task = {
    schemaVersion: CONTRACT_VERSION,
    id: "task_1",
    correlationId: "correlation_1",
    intakeKey: "intake_1",
    intakeHash: "hash_1",
    origin: { interface: "cli", actor: "tester" },
    repository: {
      id: "octo/project",
      root: repository,
      defaultBranch: "main",
      writablePaths: ["**"],
    },
    objective: "Commit the reviewed candidate",
    state: "AWAITING_HUMAN",
    version: 42,
    specification,
    approvedSpecificationHash: stableHash(specification),
    candidate: {
      baseSha,
      headSha: baseSha,
      branch: handle.branch,
      worktreePath: handle.path,
      fingerprint: inspection.fingerprint,
      patchHash: reviewedPatchHash,
      changedFiles: inspection.changedFiles,
      attempt: 1,
    },
    endgameEvidence: endgame(),
    workerIds: [],
    evidenceIds: ["evidence_test", "evidence_review"],
    steeringIds: ["steering_status_1"],
    approvalIds: ["approval_commit"],
    blockers: [],
    limitations: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T01:00:00.000Z",
  };
  const commitApproval = approval(task);
  commitApproval.context.taskVersion = 1;
  const state: VerifiedDeliveryState = {
    task,
    evidence: evidence(task.id, baseSha),
    approvals: [commitApproval],
  };
  const persistence = new FakePersistence();
  const service = new CommitService({
    state: { loadCurrent: async () => state },
    persistence,
  });
  const request: CommitRequest = {
    taskId: task.id,
    actor: "human-committer",
    message: "feat: commit exact reviewed candidate",
    acceptanceChecks: [{
      criterionId: "AC-1",
      argv: [process.execPath, "-e", "process.exit(0)"],
    }],
  };
  return {
    state,
    persistence,
    service,
    request,
    repository,
    worktree: handle.path,
    baseSha,
    reviewedPatch,
    reviewedPatchHash,
  };
}

test("commits only the byte-identical patch and persists rebound verified evidence", async (t) => {
  const fixtureValue = await fixture(t);
  const result = await fixtureValue.service.commit(fixtureValue.request);

  assert.notEqual(result.headSha, fixtureValue.baseSha);
  assert.equal(await git(fixtureValue.worktree, "rev-parse", "HEAD"), result.headSha);
  assert.equal(await git(fixtureValue.repository, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(await git(fixtureValue.worktree, "log", "-1", "--pretty=%B"), fixtureValue.request.message);
  assert.equal(await readFile(join(fixtureValue.worktree, "feature.txt"), "utf8"), "new reviewed file\n");
  assert.equal(await git(fixtureValue.worktree, "status", "--porcelain"), "");
  assert.equal(
    await git(fixtureValue.worktree, "diff", "--binary", "--full-index", "--no-ext-diff", fixtureValue.baseSha, result.headSha),
    fixtureValue.reviewedPatch.trim(),
  );
  assert.equal(result.task.version, 43);
  assert.equal(result.candidate.headSha, result.headSha);
  assert.equal(result.candidate.patchHash, fixtureValue.reviewedPatchHash);
  assert.notEqual(result.candidate.fingerprint, fixtureValue.state.task.candidate!.fingerprint);
  assert.equal(result.endgameEvidence.status, "verified");
  assert.equal(result.endgameEvidence.review.status, "clean");
  assert.ok(result.evidence.every(verifyEvidenceIntegrity));
  assert.ok(result.evidence
    .filter((item) => item.classification === "OBSERVED_COMMAND" || item.classification === "REVIEWER_FINDING")
    .every((item) => item.environment.candidateSha === result.headSha));
  assert.equal(result.evidence.filter((item) => item.classification === "REVIEWER_FINDING").length, 1);
  assert.match(result.evidence.find((item) => item.classification === "REVIEWER_FINDING")!.summary, /byte-identical commit/);
  assert.deepEqual(fixtureValue.persistence.input?.task.evidenceIds, result.evidence.map((item) => item.id));
  assert.deepEqual(fixtureValue.persistence.input?.task.candidate, result.candidate);
  assert.deepEqual(fixtureValue.persistence.input?.task.endgameEvidence, result.endgameEvidence);
});

test("rejects a stale commit approval without creating a commit", async (t) => {
  const fixtureValue = await fixture(t);
  fixtureValue.state.approvals = [approval(fixtureValue.state.task, {
    actionDigest: stableHash("stale reviewed patch"),
  })];

  await assert.rejects(fixtureValue.service.commit(fixtureValue.request), { code: "POLICY_DENIED" });
  assert.equal(await git(fixtureValue.worktree, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(fixtureValue.persistence.input, undefined);
});

test("recomputes and rejects a changed patch even when its new fingerprint was approved", async (t) => {
  const fixtureValue = await fixture(t);
  await writeFile(join(fixtureValue.worktree, "tracked.txt"), "mutated after approval\n");
  const manager = new GitWorktreeManager(fixtureValue.repository);
  const mutated = await manager.inspect(fixtureValue.worktree, fixtureValue.baseSha);
  fixtureValue.state.task.candidate = {
    ...fixtureValue.state.task.candidate!,
    fingerprint: mutated.fingerprint,
    changedFiles: mutated.changedFiles,
  };
  fixtureValue.state.approvals = [approval(fixtureValue.state.task)];

  await assert.rejects(fixtureValue.service.commit(fixtureValue.request), { code: "CONFLICT" });
  assert.equal(await git(fixtureValue.worktree, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(fixtureValue.persistence.input, undefined);
});

test("rejects a default branch commit", async (t) => {
  const fixtureValue = await fixture(t);
  fixtureValue.state.task.repository = {
    ...fixtureValue.state.task.repository,
    defaultBranch: fixtureValue.state.task.candidate!.branch,
  };
  fixtureValue.state.approvals = [approval(fixtureValue.state.task)];

  await assert.rejects(fixtureValue.service.commit(fixtureValue.request), { code: "POLICY_DENIED" });
  assert.equal(await git(fixtureValue.worktree, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(fixtureValue.persistence.input, undefined);
});

test("rejects reviewed evidence bound to another candidate SHA", async (t) => {
  const fixtureValue = await fixture(t);
  fixtureValue.state.evidence = fixtureValue.state.evidence.map((item) => withEvidenceIntegrity({
    ...item,
    environment: { ...item.environment, candidateSha: OTHER_SHA },
  }));

  await assert.rejects(fixtureValue.service.commit(fixtureValue.request), { code: "POLICY_DENIED" });
  assert.equal(await git(fixtureValue.worktree, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(fixtureValue.persistence.input, undefined);
});

test("does not persist refreshed verification when a post-commit check fails", async (t) => {
  const fixtureValue = await fixture(t);
  fixtureValue.request.acceptanceChecks = [{
    criterionId: "AC-1",
    argv: [process.execPath, "-e", "process.exit(1)"],
  }];

  await assert.rejects(fixtureValue.service.commit(fixtureValue.request), { code: "ACCEPTANCE_CHECK_FAILED" });
  assert.notEqual(await git(fixtureValue.worktree, "rev-parse", "HEAD"), fixtureValue.baseSha);
  assert.equal(fixtureValue.persistence.input, undefined);
});
