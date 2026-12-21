import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test, { type TestContext } from "node:test";
import { CONTRACT_VERSION, type CommandResult, type Specification, type Task, type WorkerAssignment, type WorkerResult } from "../src/contracts.js";
import { verifyReviewedCandidate } from "../src/delivery.js";
import { verifyEvidenceIntegrity } from "../src/evidence.js";
import { GitWorktreeManager } from "../src/git-worktree.js";
import { stableHash } from "../src/ids.js";
import { Orchestrator, type OrchestrationRequest } from "../src/orchestrator.js";
import { ProcessRunner, type CommandExecutor, type ProcessRunOptions } from "../src/process.js";
import { validateEvidence } from "../src/ship-club.js";
import { FakeWorkerAdapter, ProcessWorkerAdapter } from "../src/worker.js";

const execute = promisify(execFile);
const RAW_TOKEN = "ghp_1234567890123456";
const RAW_PRIVATE_KEY = "-----BEGIN PRIVATE KEY-----\nnot-a-real-key\n-----END PRIVATE KEY-----";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

class FakeProcessRunner implements CommandExecutor {
  readonly calls: Array<{ argv: string[]; options: ProcessRunOptions }> = [];

  constructor(
    private readonly exitCode: (cwd: string) => number,
    private readonly output?: (cwd: string) => string,
  ) {}

  async run(argv: readonly string[], options: ProcessRunOptions): Promise<CommandResult> {
    this.calls.push({ argv: [...argv], options });
    const exitCode = this.exitCode(options.cwd);
    return {
      argv: [...argv],
      cwd: options.cwd,
      exitCode,
      stdout: this.output?.(options.cwd) ?? `${exitCode === 0 ? "independent check passed" : "observed failure"} ${RAW_TOKEN}`,
      stderr: "",
      startedAt: new Date().toISOString(),
      durationMs: 1,
      timedOut: false,
    };
  }
}

function workerResult(assignment: WorkerAssignment): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: assignment.id,
    taskId: assignment.taskId,
    attempt: assignment.attempt,
    outcome: "COMPLETED",
    claims: ["Implementation complete"],
    observations: [],
    changedFiles: ["worker-claimed-file.txt"],
    verification: [{
      argv: ["worker-claimed-check"],
      cwd: assignment.worktreePath!,
      exitCode: 0,
      stdout: `informational worker claim ${RAW_PRIVATE_KEY}`,
      stderr: "",
      startedAt: new Date().toISOString(),
      durationMs: 1,
      timedOut: false,
    }],
    blockers: [],
    limitations: [],
    summary: "Worker finished",
  };
}

function task(root: string): Task {
  const specification: Specification = {
    schema_version: "1.0",
    id: "spec-1",
    title: "Bug fix",
    problem: "The acceptance check fails",
    outcome: "The acceptance check passes",
    acceptance_criteria: [{ id: "AC-1", statement: "Behavior is correct", verification: ["fake-check"] }],
  };
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "task-1",
    correlationId: "correlation-1",
    intakeKey: "intake-1",
    intakeHash: "hash-1",
    origin: { interface: "cli", actor: "test" },
    repository: { id: "repo-1", root, defaultBranch: "main", writablePaths: ["**"] },
    objective: "Fix the reproduced bug",
    state: "READY",
    version: 1,
    specification,
    approvedSpecificationHash: stableHash(specification),
    workerIds: [],
    evidenceIds: [],
    steeringIds: [],
    approvalIds: [],
    blockers: [],
    limitations: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

async function repository(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kimi-crew-orchestrator-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-crew-worktrees`, { recursive: true, force: true });
  });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "crew-test@example.invalid");
  await git(root, "config", "user.name", "Crew Test");
  await writeFile(join(root, "tracked.txt"), "base\n");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-m", "test: base");
  return root;
}

function request(root: string): OrchestrationRequest {
  return {
    task: task(root),
    kind: "bug",
    attempt: 1,
    acceptanceChecks: [{ criterionId: "AC-1", argv: ["fake-check", "AC-1"] }],
  };
}

test("returns AWAITING_HUMAN with independent evidence and an isolated candidate", async (t) => {
  const root = await repository(t);
  const defaultHead = await git(root, "rev-parse", "HEAD");
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("implementation-worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "feature.txt"), "implementation\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("independent-reviewer", [workerResult]);
  const manager = new GitWorktreeManager(root);
  const activity: Array<{ role: WorkerAssignment["role"]; kind: string }> = [];
  const result = await new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: manager,
    onWorkerActivity: (assignment, update) => activity.push({ role: assignment.role, kind: update.kind }),
  }).run(request(root));

  assert.equal(result.state, "AWAITING_HUMAN");
  assert.equal(result.baseSha, defaultHead);
  assert.equal(result.candidateSha, defaultHead);
  const finalInspection = await manager.inspect(result.worktree.path, defaultHead);
  const patch = await execute("git", ["diff", "--no-ext-diff", defaultHead, "--"], { cwd: result.worktree.path });
  assert.equal(result.candidateFingerprint, finalInspection.fingerprint);
  assert.equal(result.patchHash, stableHash(patch.stdout));
  assert.deepEqual(result.changedFiles, ["feature.txt"]);
  assert.equal(result.baseline[0]!.exitCode, 1);
  assert.equal(result.verification[0]!.exitCode, 0);
  assert.equal(result.endgameEvidence.status, "verified");
  assert.equal(result.endgameEvidence.baseline?.[0]?.status, "failed");
  assert.equal(result.endgameEvidence.review.status, "clean");
  assert.equal(validateEvidence(result.endgameEvidence, request(root).task.specification!), result.endgameEvidence);
  assert.ok(result.evidence.every(verifyEvidenceIntegrity));
  assert.equal(result.evidence[0]?.environment.phase, "baseline");
  assert.equal(result.evidence[0]?.environment.candidateSha, undefined);
  const candidateEvidence = result.evidence.filter((item) => item.environment.phase === "candidate");
  const reviewEvidence = result.evidence.filter((item) => item.environment.phase === "review");
  assert.ok(candidateEvidence.length >= 2);
  assert.ok(candidateEvidence.every((item) => item.environment.candidateSha === result.candidateSha));
  assert.equal(reviewEvidence.length, 1);
  assert.equal(reviewEvidence[0]!.environment.candidateSha, result.candidateSha);
  const serializedEvidence = JSON.stringify(result.evidence);
  assert.equal(serializedEvidence.includes(RAW_TOKEN), false);
  assert.equal(serializedEvidence.includes("not-a-real-key"), false);
  assert.equal(JSON.stringify(result.endgameEvidence).includes(RAW_TOKEN), false);
  assert.ok(result.evidence.every((item) => !item.command?.stdout.includes(RAW_TOKEN)));
  assert.ok(result.evidence.every((item) => !item.command?.stdout.includes("not-a-real-key")));
  assert.equal(result.evidence.filter((item) => item.classification === "OBSERVED_COMMAND").length, 2);
  assert.ok(result.evidence.filter((item) => item.classification === "AGENT_CLAIM").every((item) => item.result === "INFORMATIONAL"));
  assert.equal(runner.calls.length, 2);
  assert.equal(runner.calls[0]!.options.cwd, root);
  assert.equal(runner.calls[1]!.options.cwd, result.worktree.path);
  assert.equal(worker.assignments[0]!.worktreePath, result.worktree.path);
  assert.equal(reviewer.assignments[0]!.role, "review");
  assert.deepEqual(reviewer.assignments[0]!.writableScope, []);
  assert.deepEqual(reviewer.assignments[0]!.allowedTools, ["read-only"]);
  assert.deepEqual(activity, [
    { role: "implementation", kind: "REGISTERED" },
    { role: "implementation", kind: "VERIFICATION" },
    { role: "review", kind: "REGISTERED" },
  ]);
  assert.equal(await readFile(join(result.worktree.path, "feature.txt"), "utf8"), "implementation\n");
  await assert.rejects(readFile(join(root, "feature.txt"), "utf8"));
  assert.equal(await git(root, "rev-parse", "HEAD"), defaultHead);
  const reviewedTask: Task = {
    ...request(root).task,
    state: "AWAITING_HUMAN",
    candidate: {
      baseSha: result.baseSha,
      headSha: result.candidateSha,
      branch: result.worktree.branch,
      worktreePath: result.worktree.path,
      fingerprint: result.candidateFingerprint,
      patchHash: result.patchHash,
      changedFiles: result.changedFiles,
      attempt: result.attempt,
    },
    endgameEvidence: result.endgameEvidence,
    evidenceIds: result.evidence.map((item) => item.id),
  };
  assert.doesNotThrow(() => verifyReviewedCandidate(reviewedTask, result.evidence, result.candidateSha));
});

test("real Ship Club Endgame is gated and recorded without replacing observed checks", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "feature.txt"), "implementation\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  let endgameRole: WorkerAssignment["role"] | undefined;
  const result = await new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
    endgame: {
      identity: "ship-club-test",
      async run(input) {
        endgameRole = input.assignment.role;
        assert.equal(input.observedEvidence.status, "verified");
        return {
          workerResult: workerResult(input.assignment),
          evidence: input.observedEvidence,
          artifactDirectory: "/artifacts/ship-club",
          pluginVersion: "0.6.1",
        };
      },
    },
  }).run(request(root));

  assert.equal(endgameRole, "verification");
  assert.equal(result.endgameEvidence.checks.length, 1);
  assert.match(result.endgameEvidence.limitations?.at(-1) ?? "", /Kimi Crew independently reran/);
  assert.ok(result.evidence.some((record) => record.source === "reviewer:ship-club-test" && record.result === "PASSED"));
  assert.ok(result.evidence.every(verifyEvidenceIntegrity));
});

test("blocks a bug task without an observed failing baseline check", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner(() => 0);
  const worker = new FakeWorkerAdapter("worker", [workerResult]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "BUG_REPRODUCTION_REQUIRED" });
  assert.equal(worker.assignments.length, 0);
  assert.equal(reviewer.assignments.length, 0);
  assert.equal(await git(root, "branch", "--format=%(refname:short)", "--list"), "main");
});

test("rejects a WorkerResult that does not match the assignment attempt", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [(assignment) => ({ ...workerResult(assignment), attempt: 2 })]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "VALIDATION_FAILED" });
  assert.equal(reviewer.assignments.length, 0);
});

test("rejects acceptance commands that exit zero after running zero tests", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner(
    (cwd) => cwd === root ? 1 : 0,
    (cwd) => cwd === root ? "observed failing baseline" : "Tests run: 0, Failures: 0, Errors: 0, Skipped: 0",
  );
  const worker = new FakeWorkerAdapter("worker", [workerResult]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "ACCEPTANCE_CHECK_RAN_ZERO_TESTS" });
  assert.equal(reviewer.assignments.length, 0);
});

test("rejects failed independent checks despite successful worker claims", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner(() => 1);
  const worker = new FakeWorkerAdapter("worker", [workerResult]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "ACCEPTANCE_CHECK_FAILED" });
  assert.equal(worker.assignments.length, 1);
  assert.equal(reviewer.assignments.length, 0);
});

test("allows one bounded implementation rework and reruns the approved checks", async (t) => {
  const root = await repository(t);
  let candidateChecks = 0;
  const runner = new FakeProcessRunner((cwd) => {
    if (cwd === root) return 1;
    candidateChecks += 1;
    return candidateChecks === 1 ? 1 : 0;
  });
  const worker = new FakeWorkerAdapter("worker", [
    async (assignment) => {
      await writeFile(join(assignment.worktreePath!, "initial.txt"), "initial\n");
      return workerResult(assignment);
    },
    async (assignment) => {
      await writeFile(join(assignment.worktreePath!, "corrected.txt"), "corrected\n");
      return workerResult(assignment);
    },
  ]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestration = request(root);
  orchestration.maxImplementationReworks = 1;

  const result = await new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  }).run(orchestration);

  assert.equal(worker.assignments.length, 2);
  assert.match(worker.assignments[1]!.objective, /Correct the existing implementation/);
  assert.ok(worker.assignments[1]!.inputContext.some((entry) => entry.includes("Failed independent check")));
  assert.equal(worker.assignments[1]!.timeoutMs, 180_000);
  assert.equal(candidateChecks, 2);
  assert.equal(result.endgameEvidence.status, "verified");
  assert.ok(result.changedFiles.includes("initial.txt"));
  assert.ok(result.changedFiles.includes("corrected.txt"));
  assert.equal(reviewer.assignments.length, 1);
});

test("requires an orchestration-ready state and the exact approved specification hash", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner(() => 0);
  const worker = new FakeWorkerAdapter("worker", [workerResult]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });
  const invalidState = request(root);
  invalidState.task.state = "FAILED";
  await assert.rejects(orchestrator.run(invalidState), { code: "VALIDATION_FAILED" });

  const invalidHash = request(root);
  invalidHash.task.approvedSpecificationHash = stableHash("another specification");
  await assert.rejects(orchestrator.run(invalidHash), { code: "CONFLICT" });
  assert.equal(runner.calls.length, 0);
  assert.equal(worker.assignments.length, 0);
});

test("rejects candidate files outside writable scope", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "forbidden.txt"), "outside scope\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const scoped = request(root);
  scoped.task.repository.writablePaths = ["allowed/**"];
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(scoped), { code: "POLICY_DENIED" });
  assert.equal(runner.calls.length, 1);
  assert.equal(reviewer.assignments.length, 0);
});

test("rejects changes to configured specification and acceptance-test paths", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "acceptance.test"), "tampered\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("reviewer", [workerResult]);
  const protectedRequest = { ...request(root), protectedPaths: ["acceptance.test"] };
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(protectedRequest), { code: "POLICY_DENIED" });
  assert.equal(reviewer.assignments.length, 0);
});

test("rejects reviewer file mutations even when the reviewer returns a clean result", async (t) => {
  const root = await repository(t);
  const defaultHead = await git(root, "rev-parse", "HEAD");
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "feature.txt"), "implementation\n");
    return workerResult(assignment);
  }]);
  const reviewer = new FakeWorkerAdapter("reviewer", [async (assignment) => {
    await writeFile(join(assignment.worktreePath!, "feature.txt"), "reviewer mutation\n");
    return workerResult(assignment);
  }]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "DIRTY_REVIEWER_MUTATION" });
  assert.equal(await git(root, "rev-parse", "HEAD"), defaultHead);
  await assert.rejects(readFile(join(root, "feature.txt"), "utf8"));
});

test("rejects a stale candidate SHA after reviewer activity", async (t) => {
  const root = await repository(t);
  const runner = new FakeProcessRunner((cwd) => cwd === root ? 1 : 0);
  const worker = new FakeWorkerAdapter("worker", [workerResult]);
  const reviewer = new FakeWorkerAdapter("reviewer", [async (assignment) => {
    const cwd = assignment.worktreePath!;
    await writeFile(join(cwd, "reviewer.txt"), "commit\n");
    await git(cwd, "add", "reviewer.txt");
    await git(cwd, "commit", "-m", "test: reviewer mutation");
    return workerResult(assignment);
  }]);
  const orchestrator = new Orchestrator({
    worker,
    reviewer,
    processRunner: runner,
    worktreeManager: new GitWorktreeManager(root),
  });

  await assert.rejects(orchestrator.run(request(root)), { code: "STALE_CANDIDATE" });
});

test("requires distinct worker and reviewer identities", () => {
  const worker = new FakeWorkerAdapter("same-identity", [workerResult]);
  assert.throws(
    () => new Orchestrator({ worker, reviewer: worker }),
    { code: "POLICY_DENIED" },
  );
});

test("ProcessWorkerAdapter sandboxes reviews with bubblewrap and fails closed when unavailable", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kimi-crew-review-sandbox-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const assignment: WorkerAssignment = {
    schemaVersion: CONTRACT_VERSION,
    id: "review-1",
    taskId: "task-1",
    attempt: 1,
    role: "review",
    objective: "Read-only review",
    inputContext: [],
    excludedContext: [],
    writableScope: [],
    requiredSkills: [],
    allowedTools: ["read-only"],
    approvalPolicy: "none",
    budget: { maxWorkers: 1, maxRuntimeMs: 1000, maxRetries: 0 },
    timeoutMs: 1000,
    worktreePath: join(directory, "worktree"),
    branch: "crew/review",
    status: "RUNNING",
  };
  let wrappedArgv: readonly string[] = [];
  const runner: CommandExecutor = {
    async run(argv, options) {
      wrappedArgv = argv;
      return {
        argv: [...argv],
        cwd: options.cwd,
        exitCode: 0,
        stdout: JSON.stringify(workerResult(assignment)),
        stderr: "",
        startedAt: new Date().toISOString(),
        durationMs: 1,
        timedOut: false,
      };
    },
  };
  const bwrap = join(directory, "bwrap");
  await writeFile(bwrap, "");
  await chmod(bwrap, 0o755);
  const sandboxed = new ProcessWorkerAdapter({
    identity: "process-reviewer",
    command: () => ["review-command", "--check"],
    runner,
    env: { PATH: directory },
  });
  await sandboxed.run(assignment);
  assert.equal(wrappedArgv[0], bwrap);
  assert.ok(wrappedArgv.includes("--ro-bind"));
  assert.deepEqual(wrappedArgv.slice(-2), ["review-command", "--check"]);

  const unavailable = new ProcessWorkerAdapter({
    identity: "process-reviewer",
    command: () => ["review-command"],
    runner,
    env: { PATH: join(directory, "empty") },
  });
  await assert.rejects(unavailable.run(assignment), { code: "REVIEW_SANDBOX_UNAVAILABLE" });
});

test("ProcessRunner executes literal argv and bounds and redacts output", async () => {
  const runner = new ProcessRunner();
  const literal = "literal;not-a-shell-command";
  const direct = await runner.run([process.execPath, "-e", "process.stdout.write(process.argv[1])", literal], {
    cwd: process.cwd(),
  });
  assert.equal(direct.exitCode, 0);
  assert.equal(direct.stdout, literal);

  const output = await runner.run(
    [process.execPath, "-e", "process.stdout.write(process.env.CREW_TEST_TOKEN + 'x'.repeat(500))"],
    { cwd: process.cwd(), env: { CREW_TEST_TOKEN: "super-secret-token" }, maxOutputBytes: 80 },
  );
  assert.equal(output.exitCode, 0);
  assert.equal(output.stdout.includes("super-secret-token"), false);
  assert.ok(Buffer.byteLength(output.stdout) <= 80);
  assert.ok(output.stdout.includes("[REDACTED]"));
});


test("ProcessRunner timeout kills the detached process group", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kimi-crew-process-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const marker = join(directory, "grandchild-survived");
  const script = `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => require('node:fs').writeFileSync(process.argv[1], 'late'), 350)", process.argv[1]], { stdio: "ignore" });
    setInterval(() => {}, 1000);
  `;
  const result = await new ProcessRunner().run([process.execPath, "-e", script, marker], {
    cwd: directory,
    timeoutMs: 75,
  });
  assert.equal(result.timedOut, true);
  assert.equal(result.exitCode, 124);
  await new Promise((resolve) => setTimeout(resolve, 450));
  await assert.rejects(readFile(marker, "utf8"));
});
