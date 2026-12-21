import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CONTRACT_VERSION,
  type CompletionReport,
  type Evidence,
  type RepositoryScope,
  type Specification,
  type Task,
  type WorkerAssignment,
  type WorkerResult,
} from "../src/contracts.js";
import type { CreateTaskCommand, CrewControlEvent } from "../src/control-api.js";
import { Coordinator } from "../src/coordinator.js";
import { CoordinatorControl } from "../src/coordinator-control.js";
import { PolicyError } from "../src/errors.js";
import type { OrchestrationResult } from "../src/orchestrator.js";

const repository: RepositoryScope = {
  id: "repo",
  root: "/repo",
  defaultBranch: "main",
  writablePaths: ["src/**"],
};

function setup(t: TestContext): { coordinator: Coordinator; control: CoordinatorControl } {
  const directory = mkdtempSync(join(tmpdir(), "kimi-crew-control-"));
  const coordinator = new Coordinator(join(directory, "crew.sqlite"));
  t.after(() => {
    coordinator.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { coordinator, control: new CoordinatorControl(coordinator, undefined, { repositories: [repository] }) };
}

function createCommand(idempotencyKey = "request-1"): CreateTaskCommand {
  return {
    objective: "Implement durable control",
    repository,
    idempotencyKey,
    origin: { interface: "telegram", actor: "operator", externalId: "message-1" },
    correlationId: "correlation-1",
  };
}

function specification(): Specification {
  return {
    schema_version: "1.0",
    id: "spec-1",
    title: "Durable control",
    problem: "The control API needs durable state",
    outcome: "Control operations use the coordinator",
    acceptance_criteria: [{ id: "AC-1", statement: "Reports are persisted", verification: ["Read the report"] }],
  };
}

function toRunning(coordinator: Coordinator, task: Task): Task {
  let current = coordinator.transition({
    taskId: task.id,
    toState: "SPECIFYING",
    expectedVersion: task.version,
    actor: "specifier",
    reason: "Begin specification",
  });
  current = coordinator.submitSpecification({
    taskId: current.id,
    specification: specification(),
    expectedVersion: current.version,
    actor: "specifier",
  });
  current = coordinator.approveSpecification({
    taskId: current.id,
    expectedVersion: current.version,
    actor: "human",
  });
  current = coordinator.transition({
    taskId: current.id,
    toState: "BASELINING",
    expectedVersion: current.version,
    actor: "coordinator",
    reason: "Establish baseline",
  });
  return coordinator.transition({
    taskId: current.id,
    toState: "RUNNING",
    expectedVersion: current.version,
    actor: "coordinator",
    reason: "Start implementation",
  });
}

function workerResult(task: Task, assignmentId: string): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId,
    taskId: task.id,
    attempt: 1,
    outcome: "COMPLETED",
    claims: ["Work completed"],
    observations: ["Observed by test"],
    changedFiles: ["src/coordinator-control.ts"],
    verification: [],
    blockers: [],
    limitations: [],
    summary: "Worker completed",
  };
}

function verifiedCandidate(task: Task): OrchestrationResult {
  const evidence: Evidence = {
    schemaVersion: CONTRACT_VERSION,
    id: "control-evidence",
    taskId: task.id,
    criterionId: "AC-1",
    classification: "OBSERVED_COMMAND",
    source: "control-test",
    timestamp: "2026-01-01T00:00:00.000Z",
    environment: {},
    result: "PASSED",
    limitations: [],
    redactionStatus: "NOT_REQUIRED",
    summary: "Control adapter verification passed",
  };
  return {
    state: "AWAITING_HUMAN",
    taskId: task.id,
    attempt: 1,
    baseSha: "base",
    candidateSha: "candidate",
    worktree: { path: "/candidate", branch: "crew/control", baseSha: "base", headSha: "base" },
    changedFiles: ["src/coordinator-control.ts"],
    baseline: [],
    verification: [],
    workerResult: workerResult(task, "implementation"),
    reviewResult: workerResult(task, "review"),
    evidence: [evidence],
    endgameEvidence: {
      schema_version: "1.0",
      spec_id: "spec-1",
      status: "verified",
      criteria: [{
        id: "AC-1",
        status: "verified",
        evidence: [{ type: "test", summary: "Control adapter verification passed", reference: evidence.id }],
      }],
      checks: [{ command: "control-tests", status: "passed", exit_code: 0 }],
      review: { status: "clean", findings: [] },
    },
    candidateFingerprint: "control-fingerprint",
    patchHash: "control-patch-hash",
  } as OrchestrationResult;
}

test("task creation preserves origin and idempotency and reads durable tasks", async (t) => {
  const { control } = setup(t);
  const events: CrewControlEvent[] = [];
  control.subscribe((event) => events.push(event));

  const created = await control.createTask(createCommand());
  const replayed = await control.createTask(createCommand());

  assert.deepEqual(replayed, created);
  assert.deepEqual(created.origin, createCommand().origin);
  assert.equal(created.correlationId, "correlation-1");
  assert.equal(created.intakeKey, "request-1");
  assert.deepEqual(await control.listTasks(), [created]);
  assert.deepEqual(await control.getTask(created.id), created);
  assert.equal(await control.getTask("missing"), undefined);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "task.created");
  assert.equal(events[0]?.taskId, created.id);
  assert.match(events[0]?.id ?? "", /^evt_/);
  assert.deepEqual(events[0]?.data, { task: created });
});

test("task details combine durable state, transitions, steering, approvals, and evidence", async (t) => {
  const { coordinator, control } = setup(t);
  const task = await control.createTask(createCommand());
  await control.steerTask({
    taskId: task.id,
    clientKey: "detail-status",
    intent: "status",
    instruction: "Status requested",
    actor: "operator",
    origin: "command_center",
  });
  coordinator.requestApproval({
    taskId: task.id,
    kind: "COMMIT",
    actionDigest: "commit-digest",
    actor: "worker",
  });

  const details = await control.getTaskDetails(task.id);
  assert.equal(details?.task.id, task.id);
  assert.equal(details?.transitions.length, 1);
  assert.equal(details?.transitions[0]?.toState, "INTAKE");
  assert.deepEqual(details?.steering.map((event) => event.intent), ["status"]);
  assert.deepEqual(details?.approvals.map((approval) => approval.kind), ["COMMIT"]);
  assert.deepEqual(details?.evidence, []);
  assert.equal(details?.completionReport, undefined);
  assert.equal(await control.getTaskDetails("missing"), undefined);
});

test("worker observations are published and included in task details", async (t) => {
  const { coordinator, control } = setup(t);
  const task = toRunning(coordinator, await control.createTask(createCommand("worker-details")));
  const result = workerResult(task, "implementation-visible");
  const assignment: WorkerAssignment = {
    schemaVersion: CONTRACT_VERSION,
    id: result.assignmentId,
    taskId: task.id,
    attempt: 1,
    role: "implementation",
    objective: "Implement durable control",
    inputContext: [],
    excludedContext: [],
    writableScope: ["src/**"],
    requiredSkills: [],
    allowedTools: ["process"],
    approvalPolicy: "No commits",
    budget: { maxWorkers: 1, maxRuntimeMs: 1000, maxRetries: 0 },
    timeoutMs: 1000,
    branch: "crew/worker-details/attempt-1",
    status: "RUNNING",
  };
  const events: CrewControlEvent[] = [];
  control.subscribe((event) => events.push(event));

  coordinator.observeWorkerActivity(assignment, { kind: "REGISTERED", summary: "Implementation worker started" });
  coordinator.observeWorkerActivity(assignment, { kind: "TOOL", summary: "Read running" });

  const workers = await control.listWorkers();
  assert.equal(workers[0]?.assignment.id, assignment.id);
  assert.equal(workers[0]?.activities.length, 2);
  const details = await control.getTaskDetails(task.id);
  assert.equal(details?.workers[0]?.assignment.branch, assignment.branch);
  assert.deepEqual(events.map((event) => event.type), ["worker.registered", "worker.activity"]);
  assert.equal(events[0]?.taskId, task.id);
});

test("steering retains actor and idempotency and publishes only new events", async (t) => {
  const { control } = setup(t);
  const task = await control.createTask(createCommand());
  const events: CrewControlEvent[] = [];
  const unsubscribe = control.subscribe((event) => events.push(event));
  const command = {
    taskId: task.id,
    intent: "steer",
    instruction: "Focus on verification",
    clientKey: "steering-1",
    actor: "voice-user",
    origin: "voice",
  } as const;

  const steering = await control.steerTask(command);
  assert.deepEqual(await control.steerTask(command), steering);
  assert.equal(steering.actor, "voice-user");
  assert.equal(steering.instruction, "Focus on verification");
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "steering.received");
  assert.deepEqual(events[0]?.data, { steering });

  unsubscribe();
  await control.steerTask({ ...command, clientKey: "steering-2", intent: "status", instruction: "Status" });
  assert.equal(events.length, 1);
});

test("approval filters, decisions, notes, and voice denial are enforced by the adapter", async (t) => {
  const { coordinator, control } = setup(t);
  const task = await control.createTask(createCommand());
  const otherTask = await control.createTask(createCommand("request-2"));
  const deployment = coordinator.requestApproval({
    taskId: task.id,
    kind: "DEPLOYMENT",
    actionDigest: "deployment-digest",
    actor: "worker",
  });
  const otherApproval = coordinator.requestApproval({
    taskId: otherTask.id,
    kind: "COMMIT",
    actionDigest: "commit-digest",
    actor: "worker",
  });
  const events: CrewControlEvent[] = [];
  control.subscribe((event) => events.push(event));

  assert.deepEqual((await control.listApprovals({ taskId: task.id })).map((approval) => approval.id), [deployment.id]);
  assert.deepEqual((await control.listApprovals({ status: "PENDING" })).map((approval) => approval.id).sort(), [
    deployment.id,
    otherApproval.id,
  ].sort());

  await assert.rejects(
    control.decideApproval({ approvalId: deployment.id, decision: "APPROVED", actor: "voice", origin: "voice" }),
    PolicyError,
  );
  await assert.rejects(
    control.decideApproval({ approvalId: "unknown", decision: "APPROVED", actor: "voice", origin: "voice" }),
    PolicyError,
  );
  assert.equal(coordinator.store.getApproval(deployment.id)?.status, "PENDING");
  assert.equal(await control.decideApproval({
    approvalId: "unknown",
    decision: "APPROVED",
    actor: "human",
    origin: "command_center",
  }), undefined);

  const approved = await control.decideApproval({
    approvalId: deployment.id,
    decision: "APPROVED",
    actor: "human",
    origin: "command_center",
    note: "Reviewed the deployment digest",
  });
  assert.equal(approved?.status, "APPROVED");
  assert.equal(approved?.decidedBy, "human");
  assert.equal(coordinator.getAudit(task.id).at(-1)?.reason, "Reviewed the deployment digest");
  assert.deepEqual((await control.listApprovals({ taskId: task.id, status: "APPROVED" })).map((item) => item.id), [
    deployment.id,
  ]);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.type, "approval.decided");
  assert.deepEqual(events[0]?.data, { approval: approved });
});

test("completion reports are exposed through the async control contract", async (t) => {
  const { coordinator, control } = setup(t);
  let task = toRunning(coordinator, await control.createTask(createCommand()));
  task = coordinator.recordVerifiedCandidate(verifiedCandidate(task), "orchestrator");
  const report: CompletionReport = {
    built: ["Coordinator control adapter"],
    verified: ["Adapter tests"],
    blocked: [],
    limitations: [],
    evidence: ["evidence://adapter-tests"],
  };
  coordinator.completeTask({
    taskId: task.id,
    report,
    expectedVersion: task.version,
    actor: "reviewer",
  });

  assert.deepEqual(await control.getCompletionReport(task.id), report);
  assert.equal(await control.getCompletionReport("missing"), undefined);
});

test("task intake denies repositories outside the configured allowlist", async (t) => {
  const { control } = setup(t);
  await assert.rejects(
    control.createTask({
      ...createCommand("denied-repository"),
      repository: { ...repository, id: "unregistered" },
    }),
    (error: unknown) => error instanceof PolicyError && error.code === "POLICY_DENIED",
  );
});
