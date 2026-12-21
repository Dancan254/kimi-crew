import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { CONTRACT_VERSION, type PullRequestReference, type Task, type WorkerAssignment, type WorkerResult } from "../src/contracts.js";
import { CommitService, type CommitResult, type CommitRequest } from "../src/commit.js";
import { CoordinatorControl } from "../src/coordinator-control.js";
import { CoordinatorCommitPersistence, CoordinatorDeliveryState } from "../src/coordinator-delivery.js";
import { Coordinator } from "../src/coordinator.js";
import type { DeliverPullRequestRequest } from "../src/delivery.js";
import type { PlannedTask } from "../src/execution-planner.js";
import { TaskExecutionService } from "../src/execution-service.js";
import { FakeWorkerAdapter } from "../src/worker.js";

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

async function repository(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "kimi-crew-execution-"));
  const root = join(directory, "repository");
  await execute("mkdir", ["-p", root]);
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "crew-test@example.invalid");
  await git(root, "config", "user.name", "Crew Test");
  await writeFile(join(root, "check.cjs"), "const { existsSync } = require('node:fs'); process.exit(existsSync('fixed.txt') ? 0 : 1);\n");
  await writeFile(join(root, "README.md"), "Execution fixture\n");
  await git(root, "add", "README.md", "check.cjs");
  await git(root, "commit", "-m", "test: base");
  t.after(async () => rm(directory, { recursive: true, force: true }));
  return { directory, root };
}

function workerResult(assignment: WorkerAssignment): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: assignment.id,
    taskId: assignment.taskId,
    attempt: assignment.attempt,
    outcome: "COMPLETED",
    claims: [assignment.role === "review" ? "Independent review passed" : "Implementation completed"],
    observations: [],
    changedFiles: assignment.role === "review" ? [] : ["fixed.txt"],
    verification: [],
    blockers: [],
    limitations: [],
    summary: assignment.role === "review" ? "Clean independent review" : "Bounded implementation completed",
  };
}

function plannedTask(): PlannedTask {
  const specification = {
    schema_version: "1.0" as const,
    id: "execution-spec",
    title: "Fix the fixture",
    problem: "The behavior check fails",
    outcome: "The behavior check passes after a bounded implementation",
    acceptance_criteria: [{ id: "AC-1" as const, statement: "The fixed behavior is present", verification: ["Run check.cjs"] }],
    non_goals: ["Deploying or merging"],
  };
  return {
    specification,
    executionPlan: {
      schemaVersion: CONTRACT_VERSION,
      kind: "bug",
      acceptanceChecks: [{ criterionId: "AC-1", argv: [process.execPath, "check.cjs"], timeoutMs: 30_000 }],
      commitMessage: "fix: execute bounded fixture change",
      plannedAt: new Date().toISOString(),
      planner: "fake-planner",
    },
  };
}

class RealCommit {
  readonly calls: CommitRequest[] = [];
  headSha = "";
  private readonly service: CommitService;

  constructor(coordinator: Coordinator) {
    this.service = new CommitService({
      state: new CoordinatorDeliveryState(coordinator),
      persistence: new CoordinatorCommitPersistence(coordinator),
    });
  }

  async commit(request: CommitRequest): Promise<CommitResult> {
    this.calls.push(request);
    const result = await this.service.commit(request);
    this.headSha = result.headSha;
    return result;
  }
}

class FakeDelivery {
  readonly calls: DeliverPullRequestRequest[] = [];

  async deliver(request: DeliverPullRequestRequest): Promise<PullRequestReference> {
    this.calls.push(request);
    return {
      number: 42,
      url: "https://github.example/pull/42",
      headSha: request.headSha,
      baseBranch: request.baseBranch,
      headBranch: request.headBranch,
    };
  }
}

test("task intake advances through spec, Kimi worker, commit, and PR approvals without automatic delivery", async (t) => {
  const { directory, root } = await repository(t);
  const coordinator = new Coordinator(":memory:");
  const scope = { id: "fixture", root, defaultBranch: "main", writablePaths: ["fixed.txt"] };
  const control = new CoordinatorControl(coordinator, undefined, { repositories: [scope] });
  const planner = { async plan() { return plannedTask(); } };
  const worker = new FakeWorkerAdapter("kimi-implementation", [async (assignment: WorkerAssignment) => {
    await writeFile(join(assignment.worktreePath!, "fixed.txt"), "fixed\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("kimi-reviewer", [workerResult]);
  const commit = new RealCommit(coordinator);
  const delivery = new FakeDelivery();
  const service = new TaskExecutionService({
    coordinator,
    events: control,
    planner,
    worker,
    reviewer,
    commit,
    resolveRepository: async () => "example/fixture",
    deliveryFactory: () => delivery,
    worktreeParentDirectory: join(directory, "worktrees"),
    onUpdate: (task) => control.publishTaskUpdated(task),
  });
  service.start();
  t.after(() => {
    service.close();
    coordinator.close();
  });

  const created = await control.createTask({
    objective: "Fix the reproduced fixture failure",
    repository: scope,
    idempotencyKey: "execution-flow",
    origin: { interface: "command_center", actor: "operator" },
  });
  await service.settle();
  let task = coordinator.getTask(created.id)!;
  assert.equal(task.state, "AWAITING_SPEC_APPROVAL");
  assert.equal(task.executionPlan?.planner, "fake-planner");
  const specificationApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "SPECIFICATION")!;
  assert.equal(specificationApproval.status, "PENDING");
  assert.equal((specificationApproval.context.acceptanceChecks as unknown[]).length, 1);
  assert.equal(worker.assignments.length, 0);

  await control.decideApproval({ approvalId: specificationApproval.id, decision: "APPROVED", actor: "human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  assert.equal(task.state, "AWAITING_HUMAN", task.blockers.join("\n"));
  assert.equal(task.candidate?.headSha, task.candidate?.baseSha);
  assert.equal(task.candidate?.changedFiles.includes("fixed.txt"), true);
  assert.equal(task.endgameEvidence?.status, "verified");
  assert.equal(worker.assignments.length, 1);
  assert.equal(reviewer.assignments.length, 1);
  assert.equal(worker.assignments[0]?.branch, reviewer.assignments[0]?.branch);
  assert.equal(coordinator.listWorkers(task.id).length, 2);
  assert.equal(coordinator.listWorkers(task.id).every((snapshot) => snapshot.assignment.status === "COMPLETED"), true);
  await assert.rejects(readFile(join(root, "fixed.txt"), "utf8"));
  assert.equal(commit.calls.length, 0);
  assert.equal(delivery.calls.length, 0);

  const commitApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "COMMIT")!;
  assert.equal(commitApproval.status, "PENDING");
  assert.equal(commitApproval.context.taskId, task.id);
  await control.decideApproval({ approvalId: commitApproval.id, decision: "APPROVED", actor: "human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  assert.equal(task.candidate?.headSha, commit.headSha);
  assert.equal(commit.calls.length, 1);
  assert.equal(commit.calls[0]?.message, plannedTask().executionPlan.commitMessage);
  assert.equal(delivery.calls.length, 0);

  const prApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "PULL_REQUEST")!;
  assert.equal(prApproval.status, "PENDING");
  assert.equal(prApproval.context.headSha, commit.headSha);
  await control.decideApproval({ approvalId: prApproval.id, decision: "APPROVED", actor: "human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  assert.equal(delivery.calls.length, 1);
  assert.equal(task.pullRequest?.number, 42);
  assert.equal(task.pullRequest?.headSha, commit.headSha);
  assert.equal(task.state, "AWAITING_HUMAN");
  assert.equal(task.blockers.length, 0);
});
