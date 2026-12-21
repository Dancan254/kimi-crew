import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import {
  CommitService,
  commitActionDigest,
  type CommitAction,
  type CommitRequest,
} from "../src/commit.js";
import {
  CONTRACT_VERSION,
  type Task,
  type WorkerAssignment,
  type WorkerResult,
} from "../src/contracts.js";
import { Coordinator } from "../src/coordinator.js";
import {
  CoordinatorCommitPersistence,
  CoordinatorDeliveryState,
} from "../src/coordinator-delivery.js";
import {
  DeliveryService,
  pullRequestActionDigest,
  type CreatePullRequestRequest,
  type DeliverPullRequestRequest,
  type FindPullRequestRequest,
  type GitHubGateway,
  type GitPushRequest,
  type GitTransport,
} from "../src/delivery.js";
import { verifyEvidenceIntegrity } from "../src/evidence.js";
import { GitWorktreeManager } from "../src/git-worktree.js";
import { Orchestrator, type AcceptanceCheck } from "../src/orchestrator.js";
import { ProcessRunner } from "../src/process.js";
import { FakeWorkerAdapter } from "../src/worker.js";

const execute = promisify(execFile);
const FAKE_GITHUB_TOKEN = `ghp_${"a1b2c3d4e5f6".repeat(3)}`;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

function workerResult(
  assignment: WorkerAssignment,
  summary: string,
  changedFiles: string[] = [],
): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: assignment.id,
    taskId: assignment.taskId,
    attempt: assignment.attempt,
    outcome: "COMPLETED",
    claims: [summary],
    observations: [],
    changedFiles,
    verification: [],
    blockers: [],
    limitations: [],
    summary,
  };
}

class FakeGitHub implements GitHubGateway {
  created: CreatePullRequestRequest | undefined;

  async findPullRequest(_request: FindPullRequestRequest) {
    if (this.created === undefined) return null;
    return {
      number: 7,
      url: "https://github.invalid/octo/integration/pull/7",
      headSha: this.created.headSha,
      baseBranch: this.created.baseBranch,
      headBranch: this.created.headBranch,
    };
  }

  async createPullRequest(request: CreatePullRequestRequest) {
    this.created = request;
    return this.findPullRequest(request).then((reference) => {
      assert.ok(reference !== null);
      return reference;
    });
  }
}

class FakeGitTransport implements GitTransport {
  readonly pushes: GitPushRequest[] = [];

  async push(request: GitPushRequest): Promise<void> {
    this.pushes.push(request);
  }
}

function transition(coordinator: Coordinator, task: Task, toState: Parameters<Coordinator["transition"]>[0]["toState"]): Task {
  return coordinator.transition({
    taskId: task.id,
    toState,
    expectedVersion: task.version,
    actor: "integration-flow",
    reason: `Move to ${toState}`,
  });
}

test("real orchestration, explicit commit, persistence, and explicit PR delivery compose end to end", { timeout: 120_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "kimi-crew-delivery-flow-"));
  let coordinator: Coordinator | undefined;
  t.after(async () => {
    coordinator?.close();
    await rm(root, { recursive: true, force: true });
  });

  const repository = join(root, "repository");
  await mkdir(repository);
  await git(repository, "init", "-b", "main");
  await git(repository, "config", "user.email", "crew-integration@example.invalid");
  await git(repository, "config", "user.name", "Crew Integration");
  await writeFile(join(repository, "acceptance.mjs"), `
import { readFileSync } from "node:fs";
console.log(${JSON.stringify(FAKE_GITHUB_TOKEN)});
try {
  if (readFileSync("fixed.txt", "utf8").trim() !== "fixed") process.exit(1);
  console.log("acceptance passed");
} catch {
  process.exit(1);
}
`);
  await git(repository, "add", "acceptance.mjs");
  await git(repository, "commit", "-m", "test: failing acceptance baseline");
  const defaultHead = await git(repository, "rev-parse", "HEAD");

  coordinator = new Coordinator(join(root, "tasks.sqlite"));
  let task = coordinator.createTask({
    intakeKey: "delivery-flow-1",
    correlationId: "delivery-flow-correlation",
    origin: { interface: "cli", actor: "integration-tester" },
    repository: {
      id: "octo/integration",
      root: repository,
      defaultBranch: "main",
      writablePaths: ["fixed.txt"],
    },
    objective: "Make the acceptance script pass and deliver the exact reviewed commit",
  });
  task = transition(coordinator, task, "SPECIFYING");
  task = coordinator.submitSpecification({
    taskId: task.id,
    expectedVersion: task.version,
    actor: "integration-specifier",
    specification: {
      schema_version: "1.0",
      id: "SPEC-DELIVERY-FLOW",
      title: "Verified delivery flow",
      problem: "The acceptance script fails without the worker edit",
      outcome: "The exact reviewed edit passes and is delivered after human approvals",
      acceptance_criteria: [{
        id: "AC-1",
        statement: "The acceptance script passes",
        verification: ["node acceptance.mjs"],
      }],
    },
  });
  task = coordinator.approveSpecification({
    taskId: task.id,
    expectedVersion: task.version,
    actor: "integration-human",
  });
  task = transition(coordinator, task, "BASELINING");
  task = transition(coordinator, task, "RUNNING");

  const runner = new ProcessRunner();
  const worktrees = new GitWorktreeManager(repository, { runner });
  const worker = new FakeWorkerAdapter("integration-worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "fixed.txt"), "fixed\n");
    return workerResult(assignment, "Applied the bounded fix", ["fixed.txt"]);
  }]);
  const reviewer = new FakeWorkerAdapter("integration-reviewer", [
    (assignment) => workerResult(assignment, "Independent review is clean"),
  ]);
  const acceptanceChecks: AcceptanceCheck[] = [{
    criterionId: "AC-1",
    argv: [process.execPath, "acceptance.mjs"],
    timeoutMs: 30_000,
  }];
  const orchestration = await new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: worktrees,
  }).run({
    task,
    kind: "bug",
    attempt: 1,
    acceptanceChecks,
    verificationTimeoutMs: 30_000,
    worktreeParentDirectory: join(root, "worktrees"),
    protectedPaths: ["acceptance.mjs"],
  });

  assert.notEqual(orchestration.baseline[0]?.exitCode, 0);
  assert.equal(orchestration.verification[0]?.exitCode, 0);
  const reviewedCandidateRecords = orchestration.evidence.filter((item) =>
    (item.classification === "OBSERVED_COMMAND" && item.environment.phase === "candidate") ||
    item.classification === "REVIEWER_FINDING"
  );
  assert.ok(reviewedCandidateRecords.length > 0);
  assert.ok(reviewedCandidateRecords.every((item) => item.environment.candidateSha === orchestration.candidateSha));
  assert.ok(orchestration.evidence.every(verifyEvidenceIntegrity));
  assert.equal(JSON.stringify(orchestration.evidence).includes(FAKE_GITHUB_TOKEN), false);

  task = coordinator.recordVerifiedCandidate(orchestration, "integration-orchestrator");
  task = transition(coordinator, task, "AWAITING_HUMAN");
  assert.equal(task.candidate?.headSha, defaultHead);

  const state = new CoordinatorDeliveryState(coordinator);
  const commitService = new CommitService({
    state,
    persistence: new CoordinatorCommitPersistence(coordinator),
    processRunner: runner,
  });
  const commitRequest: CommitRequest = {
    taskId: task.id,
    actor: "integration-human",
    message: "fix: apply reviewed acceptance fix",
    acceptanceChecks,
  };
  await assert.rejects(commitService.commit(commitRequest), { code: "POLICY_DENIED" });
  assert.equal(await git(orchestration.worktree.path, "rev-parse", "HEAD"), defaultHead);

  const reviewedCandidate = task.candidate!;
  const commitAction: CommitAction = {
    taskId: task.id,
    baseSha: reviewedCandidate.baseSha,
    branch: reviewedCandidate.branch,
    patchHash: reviewedCandidate.patchHash,
    fingerprint: reviewedCandidate.fingerprint,
    changedFiles: reviewedCandidate.changedFiles,
  };
  const commitApproval = coordinator.requestApproval({
    taskId: task.id,
    kind: "COMMIT",
    actor: "integration-orchestrator",
    actionDigest: commitActionDigest(commitAction),
    context: {
      taskId: commitAction.taskId,
      baseSha: commitAction.baseSha,
      branch: commitAction.branch,
      patchHash: commitAction.patchHash,
      fingerprint: commitAction.fingerprint,
      changedFiles: [...commitAction.changedFiles],
    },
    expectedVersion: task.version,
  });
  task = coordinator.getTask(task.id)!;
  coordinator.decideApproval({
    approvalId: commitApproval.id,
    decision: "APPROVED",
    actor: "integration-human",
    expectedVersion: task.version,
  });

  const committed = await commitService.commit(commitRequest);
  assert.notEqual(committed.headSha, defaultHead);
  assert.equal(await git(orchestration.worktree.path, "rev-parse", "HEAD"), committed.headSha);
  assert.equal(await git(repository, "rev-parse", "HEAD"), defaultHead);
  assert.equal(await git(repository, "status", "--porcelain"), "");
  await assert.rejects(readFile(join(repository, "fixed.txt"), "utf8"));

  task = coordinator.getTask(task.id)!;
  const currentIds = new Set(task.evidenceIds);
  const currentEvidence = coordinator.store.listEvidence(task.id).filter((item) => currentIds.has(item.id));
  assert.ok(currentEvidence.every(verifyEvidenceIntegrity));
  const committedCandidateRecords = currentEvidence.filter((item) =>
    (item.classification === "OBSERVED_COMMAND" && item.environment.phase === "candidate") ||
    item.classification === "REVIEWER_FINDING"
  );
  assert.ok(committedCandidateRecords.length > 0);
  assert.ok(committedCandidateRecords.every((item) => item.environment.candidateSha === committed.headSha));
  assert.equal(JSON.stringify(currentEvidence).includes(FAKE_GITHUB_TOKEN), false);
  assert.ok(committedCandidateRecords.some((item) => item.command?.stdout.includes("[REDACTED]") ?? false));

  const github = new FakeGitHub();
  const gitTransport = new FakeGitTransport();
  const delivery = new DeliveryService({
    github,
    git: gitTransport,
    state,
    policy: ["octo/integration"],
    configuredSecrets: [FAKE_GITHUB_TOKEN],
  });
  const prRequest: DeliverPullRequestRequest = {
    taskId: task.id,
    repository: "octo/integration",
    baseBranch: "main",
    headBranch: committed.candidate.branch,
    headSha: committed.headSha,
  };
  await assert.rejects(delivery.deliver(prRequest), { code: "POLICY_DENIED" });
  assert.equal(github.created, undefined);
  assert.equal(gitTransport.pushes.length, 0);

  const prApproval = coordinator.requestApproval({
    taskId: task.id,
    kind: "PULL_REQUEST",
    actor: "integration-orchestrator",
    actionDigest: pullRequestActionDigest(prRequest),
    context: {
      taskId: prRequest.taskId,
      repository: prRequest.repository,
      baseBranch: prRequest.baseBranch,
      headBranch: prRequest.headBranch,
      headSha: prRequest.headSha,
    },
    expectedVersion: task.version,
  });
  task = coordinator.getTask(task.id)!;
  coordinator.decideApproval({
    approvalId: prApproval.id,
    decision: "APPROVED",
    actor: "integration-human",
    expectedVersion: task.version,
  });

  const pullRequest = await delivery.deliver(prRequest);
  assert.equal(pullRequest.number, 7);
  assert.equal((github.created as CreatePullRequestRequest | undefined)?.headSha, committed.headSha);
  assert.deepEqual(gitTransport.pushes, [{
    repository: "octo/integration",
    branch: committed.candidate.branch,
    sha: committed.headSha,
  }]);
  assert.equal(await git(repository, "rev-parse", "HEAD"), defaultHead);

  const databasePath = join(root, "tasks.sqlite");
  coordinator.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    const path = `${databasePath}${suffix}`;
    if (existsSync(path)) {
      assert.equal((await readFile(path)).includes(FAKE_GITHUB_TOKEN), false, `raw token found in ${suffix || "SQLite"}`);
    }
  }
});
