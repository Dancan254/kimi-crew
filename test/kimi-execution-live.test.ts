import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { CommitService } from "../src/commit.js";
import type { PullRequestReference } from "../src/contracts.js";
import { CoordinatorControl } from "../src/coordinator-control.js";
import { CoordinatorCommitPersistence, CoordinatorDeliveryState } from "../src/coordinator-delivery.js";
import { Coordinator } from "../src/coordinator.js";
import { KimiAcpAdapter } from "../src/adapters/kimi-acp.js";
import { KimiExecutionPlanner } from "../src/execution-planner.js";
import { allowBoundedWorkerPermission, denyPermission } from "../src/execution-runtime.js";
import { TaskExecutionService } from "../src/execution-service.js";
import { KimiAcpWorkerSessionFactory, KimiWorkerAdapter } from "../src/kimi-worker.js";
import { ProcessRunner } from "../src/process.js";
import { ShipClubEndgameVerifier } from "../src/ship-club-endgame.js";

const execute = promisify(execFile);
const enabled = process.env.KIMI_CREW_KIMI_LIVE_TEST === "1";
const brokenGreeting = "exports.greeting = function greeting(name) { return `Hello, ${name}`; };\n";

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execute("git", args, { cwd });
}

test("real Kimi plans, implements, reviews, and delivers only through explicit approvals", {
  skip: enabled ? false : "Set KIMI_CREW_KIMI_LIVE_TEST=1 with an authenticated Kimi CLI to run the disposable live coding flow",
}, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "kimi-crew-live-execution-"));
  const root = join(directory, "repository");
  await mkdir(root, { recursive: true });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "crew-live@example.invalid");
  await git(root, "config", "user.name", "Crew Live Test");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "kimi-crew-live-fixture", private: true, scripts: { test: "node test.cjs" } }, null, 2));
  await writeFile(join(root, "greeting.cjs"), brokenGreeting);
  await writeFile(join(root, "test.cjs"), "const assert = require('node:assert/strict'); const { greeting } = require('./greeting.cjs'); assert.equal(greeting('Kimi'), 'Hello, Kimi!'); console.log('greeting passed');\n");
  await git(root, "add", "package.json", "greeting.cjs", "test.cjs");
  await git(root, "commit", "-m", "test: broken greeting fixture");

  const coordinator = new Coordinator(":memory:");
  const scope = { id: "live-fixture", root, defaultBranch: "main", writablePaths: ["greeting.cjs", "test.cjs"] };
  const control = new CoordinatorControl(coordinator, undefined, { repositories: [scope] });
  const plannerAcp = new KimiAcpAdapter({ onPermission: denyPermission });
  const workerAcp = new KimiAcpAdapter({ onPermission: allowBoundedWorkerPermission });
  const reviewerAcp = new KimiAcpAdapter({ onPermission: denyPermission });
  const shipClubRoot = process.env.KIMI_CREW_SHIP_CLUB_ROOT?.trim();
  const shipClubVersion = process.env.KIMI_CREW_SHIP_CLUB_VERSION?.trim();
  const shipClubArtifacts = join(directory, "ship-club-artifacts");
  await mkdir(shipClubArtifacts, { recursive: true });
  const endgameAcp = shipClubRoot && shipClubVersion ? new KimiAcpAdapter({
    args: ["--skills-dir", join(shipClubRoot, "adapters/kimi/skills"), "--add-dir", shipClubArtifacts, "acp"],
    onPermission: allowBoundedWorkerPermission,
  }) : undefined;
  const endgame = endgameAcp && shipClubRoot && shipClubVersion ? new ShipClubEndgameVerifier({
    worker: new KimiWorkerAdapter({
      factory: new KimiAcpWorkerSessionFactory(endgameAcp),
      identity: "live-ship-club-endgame",
    }),
    pluginRoot: shipClubRoot,
    artifactRoot: shipClubArtifacts,
    expectedVersion: shipClubVersion,
  }) : undefined;
  const runner = new ProcessRunner();
  const state = new CoordinatorDeliveryState(coordinator);
  const deliveryCalls: unknown[] = [];
  const service = new TaskExecutionService({
    coordinator,
    events: control,
    planner: new KimiExecutionPlanner({ factory: new KimiAcpWorkerSessionFactory(plannerAcp), timeoutMs: 240_000 }),
    worker: new KimiWorkerAdapter({ factory: new KimiAcpWorkerSessionFactory(workerAcp), identity: "live-kimi-implementation" }),
    reviewer: new KimiWorkerAdapter({ factory: new KimiAcpWorkerSessionFactory(reviewerAcp), identity: "live-kimi-reviewer" }),
    ...(endgame ? { endgame } : {}),
    commit: new CommitService({ state, persistence: new CoordinatorCommitPersistence(coordinator), processRunner: runner }),
    resolveRepository: async () => "example/live-fixture",
    deliveryFactory: () => ({
      async deliver(request): Promise<PullRequestReference> {
        deliveryCalls.push(request);
        return { number: 1, url: "https://example.invalid/pr/1", headSha: request.headSha, baseBranch: request.baseBranch, headBranch: request.headBranch };
      },
    }),
    processRunner: runner,
    workerTimeoutMs: 360_000,
    verificationTimeoutMs: 60_000,
    worktreeParentDirectory: join(directory, "worktrees"),
    onUpdate: (task) => control.publishTaskUpdated(task),
    onClose: async () => { await Promise.allSettled([plannerAcp.close(), workerAcp.close(), reviewerAcp.close(), ...(endgameAcp ? [endgameAcp.close()] : [])]); },
  });
  service.start();
  t.after(async () => {
    await service.close();
    coordinator.close();
    await rm(directory, { recursive: true, force: true });
  });

  const created = await control.createTask({
    objective: "Fix the greeting bug so greeting('Kimi') returns 'Hello, Kimi!' and npm test passes. Keep the change bounded to greeting.cjs and its test.",
    repository: scope,
    idempotencyKey: `live-${Date.now()}`,
    origin: { interface: "cli", actor: "live-test" },
  });
  await service.settle();
  let task = coordinator.getTask(created.id)!;
  assert.equal(task.state, "AWAITING_SPEC_APPROVAL", task.blockers.join("\n"));
  const specApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "SPECIFICATION")!;
  await control.decideApproval({ approvalId: specApproval.id, decision: "APPROVED", actor: "live-human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  assert.equal(task.state, "AWAITING_HUMAN", JSON.stringify({
    blockers: task.blockers,
    workers: coordinator.listWorkers(task.id).map((worker) => ({
      role: worker.assignment.role,
      outcome: worker.result?.outcome,
      summary: worker.result?.summary,
      blockers: worker.result?.blockers,
      observations: worker.result?.observations,
      activity: worker.activities.map((activity) => ({ summary: activity.summary, detail: activity.detail })),
    })),
  }));
  assert.equal(task.endgameEvidence?.status, "verified");
  const commitApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "COMMIT")!;
  await control.decideApproval({ approvalId: commitApproval.id, decision: "APPROVED", actor: "live-human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  const prApproval = coordinator.store.listApprovals(task.id).find((approval) => approval.kind === "PULL_REQUEST")!;
  assert.equal(prApproval.status, "PENDING", task.blockers.join("\n"));
  assert.equal(deliveryCalls.length, 0);
  await control.decideApproval({ approvalId: prApproval.id, decision: "APPROVED", actor: "live-human", origin: "command_center" });
  await service.settle();
  task = coordinator.getTask(task.id)!;
  assert.equal(task.pullRequest?.number, 1, task.blockers.join("\n"));
  assert.equal(deliveryCalls.length, 1);
  const candidateGreeting = await readFile(join(task.candidate!.worktreePath, "greeting.cjs"), "utf8");
  assert.notEqual(candidateGreeting, brokenGreeting);
  const verification = await runner.run(["npm", "test"], { cwd: task.candidate!.worktreePath, timeoutMs: 60_000 });
  assert.equal(verification.exitCode, 0, verification.stderr || verification.stdout);
  assert.equal(await readFile(join(root, "greeting.cjs"), "utf8"), brokenGreeting);
  const roles = coordinator.listWorkers(task.id).map((worker) => worker.assignment.role);
  assert.ok(roles.includes("specifier") && roles.includes("implementation") && roles.includes("review"));
  if (endgame) {
    assert.ok(roles.includes("verification"));
    assert.ok(coordinator.store.listEvidence(task.id).some((record) => record.source === "reviewer:live-ship-club-endgame" && record.result === "PASSED"));
  }
});
