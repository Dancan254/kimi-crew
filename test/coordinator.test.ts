import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CONTRACT_VERSION,
  type CompletionReport,
  type Evidence,
  type Specification,
  type Task,
  type WorkerAssignment,
  type WorkerResult,
} from "../src/contracts.js";
import { Coordinator, type CreateTaskInput } from "../src/coordinator.js";
import { redactEvidence, withEvidenceIntegrity } from "../src/evidence.js";
import { ConflictError, ValidationError } from "../src/errors.js";
import { stableHash } from "../src/ids.js";
import type { OrchestrationResult } from "../src/orchestrator.js";
import { ActiveWorkerSessionRegistry, SteeringService } from "../src/steering.js";

function databasePath(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "kimi-crew-coordinator-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "crew.sqlite");
}

function createInput(intakeKey = "task-1"): CreateTaskInput {
  return {
    intakeKey,
    origin: { interface: "cli", actor: "operator" },
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src"] },
    objective: "Implement durable coordination",
  };
}

function specification(title = "Durable coordinator"): Specification {
  return {
    schema_version: "1.0",
    id: "spec-1",
    title,
    problem: "State must survive restarts",
    outcome: "Durable, auditable coordination",
    acceptance_criteria: [{ id: "AC-1", statement: "State survives restart", verification: ["Restart test"] }],
  };
}

function workerResult(task: Task, assignmentId: string, outcome: WorkerResult["outcome"] = "COMPLETED"): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId,
    taskId: task.id,
    attempt: 1,
    outcome,
    claims: outcome === "COMPLETED" ? ["Implementation finished"] : [],
    observations: ["Observed by test"],
    changedFiles: outcome === "COMPLETED" ? ["src/coordinator.ts"] : [],
    verification: [],
    blockers: outcome === "BLOCKED" ? ["External dependency"] : [],
    limitations: [],
    summary: `${outcome.toLowerCase()} worker result`,
  };
}

function workerAssignment(task: Task, result: WorkerResult): WorkerAssignment {
  const role = task.state === "RUNNING"
    ? "implementation"
    : task.state === "VERIFYING"
      ? "verification"
      : task.state === "BASELINING"
        ? "reproduction"
        : "specifier";
  return {
    schemaVersion: CONTRACT_VERSION,
    id: result.assignmentId,
    taskId: task.id,
    attempt: result.attempt,
    role,
    objective: "Test worker assignment",
    inputContext: [],
    excludedContext: [],
    writableScope: [],
    requiredSkills: [],
    allowedTools: [],
    approvalPolicy: "none",
    budget: { maxWorkers: 1, maxRuntimeMs: 1000, maxRetries: 0 },
    timeoutMs: 1000,
    status: "RUNNING",
  };
}

function registerResult(coordinator: Coordinator, task: Task, result: WorkerResult, actor = "worker"): Task {
  return coordinator.registerWorkerAssignment(workerAssignment(task, result), actor);
}

function recordRegistered(coordinator: Coordinator, task: Task, result: WorkerResult, actor = "worker"): Task {
  const registered = registerResult(coordinator, task, result, actor);
  return coordinator.recordWorkerResult({ result, expectedVersion: registered.version, actor });
}

function verifiedCandidate(task: Task): OrchestrationResult {
  const evidence: Evidence = {
    schemaVersion: CONTRACT_VERSION,
    id: "evidence-observed-check",
    taskId: task.id,
    criterionId: "AC-1",
    classification: "OBSERVED_COMMAND",
    source: "test-runner",
    timestamp: "2026-01-01T00:00:00.000Z",
    environment: { API_TOKEN: "raw-environment-secret" },
    result: "PASSED",
    limitations: [],
    redactionStatus: "NOT_REQUIRED",
    summary: "Observed acceptance check passed with ghp_1234567890abcdefghij",
  };
  return {
    state: "AWAITING_HUMAN",
    taskId: task.id,
    attempt: 1,
    baseSha: "base-sha",
    candidateSha: "candidate-sha",
    worktree: { path: "/candidate-worktree", branch: "crew/task-1", baseSha: "base-sha", headSha: "base-sha" },
    changedFiles: ["src/coordinator.ts"],
    baseline: [],
    verification: [],
    workerResult: workerResult(task, "candidate-implementation"),
    reviewResult: workerResult(task, "candidate-review"),
    evidence: [evidence],
    endgameEvidence: {
      schema_version: "1.0",
      spec_id: "spec-1",
      status: "verified",
      criteria: [{
        id: "AC-1",
        status: "verified",
        evidence: [{ type: "command", summary: "Observed acceptance check passed", reference: evidence.id }],
      }],
      checks: [{ command: "npm test", status: "passed", exit_code: 0 }],
      review: { status: "clean", findings: [] },
    },
    candidateFingerprint: "candidate-fingerprint",
    patchHash: "candidate-patch-hash",
  } as OrchestrationResult;
}

function toReady(coordinator: Coordinator, task: Task): Task {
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
  return coordinator.approveSpecification({
    taskId: current.id,
    expectedVersion: current.version,
    actor: "approver",
    reason: "Specification is complete",
  });
}

function toRunning(coordinator: Coordinator, task: Task): Task {
  let current = toReady(coordinator, task);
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

test("intake retries are idempotent and conflicting key reuse is rejected", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    const input = createInput();
    const task = coordinator.createTask(input);
    assert.equal(task.state, "INTAKE");
    assert.equal(task.version, 1);
    assert.deepEqual(coordinator.createTask(input), task);
    assert.equal(coordinator.listTasks().length, 1);
    assert.throws(() => coordinator.createTask({ ...input, objective: "Different objective" }), ConflictError);
    assert.equal(coordinator.getAudit(task.id).length, 1);
  } finally {
    coordinator.close();
  }
});

test("material specification updates expire old approval and require a new hash approval", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    let task = coordinator.createTask(createInput());
    task = coordinator.transition({
      taskId: task.id,
      toState: "SPECIFYING",
      expectedVersion: task.version,
      actor: "specifier",
      reason: "Begin specification",
    });
    task = coordinator.submitSpecification({
      taskId: task.id,
      specification: specification("First specification"),
      expectedVersion: task.version,
      actor: "specifier",
    });
    const firstApproval = coordinator.requestApproval({
      taskId: task.id,
      kind: "SPECIFICATION",
      actor: "specifier",
      expectedVersion: task.version,
    });
    task = coordinator.getTask(task.id)!;
    task = coordinator.submitSpecification({
      taskId: task.id,
      specification: specification("Materially changed specification"),
      expectedVersion: task.version,
      actor: "specifier",
      reason: "Acceptance criteria changed",
    });
    assert.equal(coordinator.store.getApproval(firstApproval.id)?.status, "EXPIRED");
    assert.throws(
      () => coordinator.decideApproval({ approvalId: firstApproval.id, decision: "APPROVED", actor: "approver" }),
      ConflictError,
    );

    task = coordinator.approveSpecification({ taskId: task.id, expectedVersion: task.version, actor: "approver" });
    assert.equal(task.state, "READY");
    assert.equal(task.approvedSpecificationHash, stableHash(task.specification));
    assert.notEqual(task.approvedSpecificationHash, firstApproval.actionDigest);
  } finally {
    coordinator.close();
  }
});

test("steering intents are distinct, sequenced, idempotent, and cancellation skips queues", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    let task = coordinator.createTask(createInput());
    const queued = coordinator.steer({
      taskId: task.id,
      clientKey: "queue-1",
      intent: "queue",
      instruction: "Do this next",
      actor: "operator",
      expectedVersion: task.version,
    });
    assert.equal(queued.status, "DEFERRED");
    assert.equal(queued.sequence, 1);
    task = coordinator.getTask(task.id)!;
    assert.deepEqual(
      coordinator.steer({
        taskId: task.id,
        clientKey: "queue-1",
        intent: "queue",
        instruction: "Do this next",
        actor: "operator",
        expectedVersion: 1,
      }),
      queued,
    );
    assert.equal(coordinator.getTask(task.id)?.version, task.version);

    coordinator.steer({ taskId: task.id, clientKey: "steer-1", intent: "steer", actor: "operator" });
    coordinator.steer({ taskId: task.id, clientKey: "status-1", intent: "status", actor: "operator" });
    coordinator.steer({ taskId: task.id, clientKey: "cancel-1", intent: "cancel", actor: "operator" });
    task = coordinator.getTask(task.id)!;
    assert.equal(task.state, "CANCELLED");
    const events = coordinator.store.listSteeringEvents(task.id);
    assert.deepEqual(events.map((event) => event.sequence), [1, 2, 3, 4]);
    assert.deepEqual(events.map((event) => event.intent), ["queue", "steer", "status", "cancel"]);
    assert.equal(events[0]?.status, "SKIPPED");
    assert.equal(events[3]?.status, "OBSERVED");

    assert.throws(
      () => coordinator.steer({ taskId: task.id, clientKey: "stale", intent: "status", actor: "operator", expectedVersion: 1 }),
      ConflictError,
    );
    const afterCancel = coordinator.steer({ taskId: task.id, clientKey: "queue-after-cancel", intent: "queue", actor: "operator" });
    assert.equal(afterCancel.status, "SKIPPED");
    assert.equal(afterCancel.sequence, 5);
    assert.equal(coordinator.getTask(task.id)?.state, "CANCELLED");
  } finally {
    coordinator.close();
  }
});

test("worker results are idempotent, stale writes fail, and terminal tasks ignore late results", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    let task = toRunning(coordinator, coordinator.createTask(createInput()));
    const implementation = workerResult(task, "assignment-implementation");
    const registered = registerResult(coordinator, task, implementation);
    assert.equal(registered.activeAssignmentId, implementation.assignmentId);
    assert.equal(registered.currentAttempt, implementation.attempt);
    assert.ok(registered.workerIds.includes(implementation.assignmentId));
    assert.deepEqual(registerResult(coordinator, registered, implementation), registered);
    assert.throws(() => coordinator.recordWorkerResult({
      result: workerResult(task, "same-attempt-late-assignment", "FAILED"),
      expectedVersion: registered.version,
      actor: "stale-worker",
    }), ConflictError);
    task = coordinator.recordWorkerResult({ result: implementation, expectedVersion: registered.version, actor: "worker" });
    assert.equal(task.state, "VERIFYING");
    assert.equal(task.activeAssignmentId, undefined);
    const completedVersion = task.version;
    assert.equal(
      coordinator.recordWorkerResult({ result: implementation, expectedVersion: 1, actor: "worker" }).version,
      completedVersion,
    );
    assert.throws(
      () => coordinator.recordWorkerResult({
        result: workerResult(task, "stale-assignment"),
        expectedVersion: task.version,
        actor: "worker",
      }),
      ConflictError,
    );

    task = recordRegistered(coordinator, task, workerResult(task, "assignment-verification"), "verifier");
    assert.equal(task.state, "INDEPENDENT_REVIEW");
    assert.throws(() => coordinator.completeTask({
      taskId: task.id,
      report: { built: [], verified: [], blocked: [], limitations: [], evidence: [] },
      expectedVersion: task.version,
      actor: "reviewer",
    }), ValidationError);

    task = coordinator.transition({
      taskId: task.id,
      toState: "CANCELLED",
      expectedVersion: task.version,
      actor: "operator",
      reason: "Finish stale-result test",
    });
    const lateResult = workerResult(task, "late-assignment", "FAILED");
    const afterLateResult = coordinator.recordWorkerResult({
      result: lateResult,
      expectedVersion: 1,
      actor: "late-worker",
    });
    assert.deepEqual(afterLateResult, task);
    assert.equal(coordinator.store.getWorkerResult(lateResult.assignmentId, lateResult.attempt), undefined);
  } finally {
    coordinator.close();
  }
});

test("worker activity and assignments remain inspectable after completion and restart", (t) => {
  const filename = databasePath(t);
  const coordinator = new Coordinator(filename);
  const running = toRunning(coordinator, coordinator.createTask(createInput("worker-visibility")));
  const implementation = workerResult(running, "assignment-implementation");
  const credential = "ghp_1234567890123456";
  implementation.observations.push(`Observed token ${credential}`);
  const assignment = {
    ...workerAssignment(running, implementation),
    branch: "crew/worker-visibility/attempt-1",
    worktreePath: "/tmp/worker-visibility",
  };
  const events: string[] = [];
  coordinator.subscribeToWorkers((event) => events.push(event.type));
  try {
    const registered = coordinator.registerWorkerAssignment(assignment, "test-worker");
    coordinator.observeWorkerActivity(assignment, {
      kind: "TOOL",
      summary: "Read running",
      detail: `Tool call tool-1\nAuthorization: Bearer ${credential}`,
    });
    const task = coordinator.recordWorkerResult({
      result: implementation,
      expectedVersion: registered.version,
      actor: "test-worker",
    });
    assert.equal(task.state, "VERIFYING");
    const snapshot = coordinator.listWorkers(running.id)[0];
    assert.equal(snapshot?.assignment.status, "COMPLETED");
    assert.equal(snapshot?.assignment.branch, assignment.branch);
    assert.equal(snapshot?.result?.summary, implementation.summary);
    assert.deepEqual(snapshot?.activities.map((activity) => activity.kind), ["REGISTERED", "TOOL", "COMPLETED"]);
    assert.ok(snapshot?.registeredAt && snapshot.updatedAt && snapshot.completedAt);
    assert.equal(JSON.stringify(snapshot).includes(credential), false);
    assert.match(snapshot?.activities[1]?.detail ?? "", /\[REDACTED\]/);
    assert.match(snapshot?.result?.observations.at(-1) ?? "", /\[REDACTED\]/);
    assert.deepEqual(events, ["worker.registered", "worker.activity", "worker.completed"]);
  } finally {
    coordinator.close();
  }

  const reopened = new Coordinator(filename);
  try {
    const recovered = reopened.listWorkers(running.id)[0];
    assert.equal(recovered?.assignment.id, assignment.id);
    assert.equal(recovered?.activities[1]?.summary, "Read running");
    assert.equal(recovered?.result?.assignmentId, assignment.id);
  } finally {
    reopened.close();
  }
});

test("verified candidates persist exact evidence and gate completion", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    const running = toRunning(coordinator, coordinator.createTask(createInput()));
    const result = verifiedCandidate(running);
    const registered = registerResult(coordinator, running, result.workerResult);
    const task = coordinator.recordVerifiedCandidate(result, "orchestrator");
    assert.equal(task.state, "INDEPENDENT_REVIEW");
    assert.equal(task.version, registered.version + 2);
    assert.equal(task.currentAttempt, 1);
    assert.equal(task.activeAssignmentId, undefined);
    assert.deepEqual(task.evidenceIds, ["evidence-observed-check"]);
    assert.deepEqual(task.candidate, {
      baseSha: "base-sha",
      headSha: "candidate-sha",
      branch: "crew/task-1",
      worktreePath: "/candidate-worktree",
      fingerprint: "candidate-fingerprint",
      patchHash: "candidate-patch-hash",
      changedFiles: ["src/coordinator.ts"],
      attempt: 1,
    });
    assert.equal(task.endgameEvidence?.status, "verified");
    const normalizedEvidence = result.evidence.map((item) => withEvidenceIntegrity(redactEvidence(item)));
    assert.deepEqual(coordinator.listEvidence(task.id), normalizedEvidence);
    assert.deepEqual(coordinator.getEvidence("evidence-observed-check"), normalizedEvidence[0]);
    assert.doesNotMatch(JSON.stringify(normalizedEvidence), /ghp_1234567890abcdefghij|raw-environment-secret/);
    assert.equal(coordinator.store.getWorkerResult("candidate-implementation", 1)?.outcome, "COMPLETED");
    assert.equal(coordinator.store.getWorkerResult("candidate-review", 1)?.outcome, "COMPLETED");
    assert.deepEqual(coordinator.recordVerifiedCandidate(result, "orchestrator"), task);

    const report: CompletionReport = {
      built: ["Durable coordinator"],
      verified: ["Observed acceptance check passed"],
      blocked: [],
      limitations: [],
      evidence: ["evidence-observed-check"],
    };
    const completion = coordinator.completeTask({
      taskId: task.id,
      report,
      expectedVersion: task.version,
      actor: "reviewer",
    });
    assert.equal(completion.task.state, "COMPLETED");
    assert.deepEqual(coordinator.getCompletionReport(task.id), report);
  } finally {
    coordinator.close();
  }
});

test("worker results reject invalid envelopes, disallowed states, and older attempts", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    const ready = toReady(coordinator, coordinator.createTask(createInput("ready")));
    assert.throws(
      () => coordinator.recordWorkerResult({ result: workerResult(ready, "ready-worker"), expectedVersion: ready.version, actor: "worker" }),
      ValidationError,
    );
    let running = toRunning(coordinator, coordinator.createTask(createInput("attempts")));
    assert.throws(
      () => coordinator.recordWorkerResult({
        result: { ...workerResult(running, "bad-schema"), schemaVersion: 2 as typeof CONTRACT_VERSION },
        expectedVersion: running.version,
        actor: "worker",
      }),
      ValidationError,
    );
    assert.throws(
      () => coordinator.recordWorkerResult({
        result: { ...workerResult(running, "bad-attempt"), attempt: 0 },
        expectedVersion: running.version,
        actor: "worker",
      }),
      ValidationError,
    );
    running = recordRegistered(coordinator, running, { ...workerResult(running, "attempt-2"), attempt: 2 });
    assert.equal(running.currentAttempt, 2);
    assert.throws(
      () => coordinator.recordWorkerResult({
        result: workerResult(running, "older-attempt", "BLOCKED"),
        expectedVersion: running.version,
        actor: "worker",
      }),
      ConflictError,
    );
  } finally {
    coordinator.close();
  }
});

test("waiting tasks resume safely and recovery blocks and fences active work", (t) => {
  const path = databasePath(t);
  const coordinator = new Coordinator(path);
  let active = toRunning(coordinator, coordinator.createTask(createInput("active")));
  active = registerResult(coordinator, active, workerResult(active, "pre-recovery-worker"));
  let waiting = toRunning(coordinator, coordinator.createTask(createInput("waiting")));
  waiting = coordinator.transition({
    taskId: waiting.id,
    toState: "AWAITING_HUMAN",
    expectedVersion: waiting.version,
    actor: "operator",
    reason: "Need human input",
  });
  assert.equal(waiting.resumeState, "RUNNING");
  assert.throws(
    () => coordinator.transition({
      taskId: waiting.id,
      toState: "VERIFYING",
      expectedVersion: waiting.version,
      actor: "operator",
      reason: "Illegal skip",
    }),
    ValidationError,
  );
  coordinator.close();

  const reopened = new Coordinator(path);
  try {
    assert.deepEqual(reopened.getTask(active.id), active);
    assert.deepEqual(reopened.getTask(waiting.id), waiting);
    const fenced = reopened.recover();
    assert.deepEqual(fenced.map((task) => task.id), [active.id]);
    assert.equal(fenced[0]?.state, "BLOCKED");
    assert.equal(fenced[0]?.resumeState, "RUNNING");
    assert.equal(fenced[0]?.currentAttempt, 2);
    assert.equal(fenced[0]?.activeAssignmentId, undefined);
    assert.match(fenced[0]?.blockers.at(-1) ?? "", /reconciliation/);
    assert.equal(reopened.getTask(active.id)?.version, active.version + 1);
    assert.deepEqual(reopened.getTask(waiting.id), waiting);
    assert.deepEqual(reopened.recover(), []);

    const resumed = reopened.transition({
      taskId: waiting.id,
      toState: "RUNNING",
      expectedVersion: waiting.version,
      actor: "operator",
      reason: "Human input received",
    });
    assert.equal(resumed.state, "RUNNING");
    assert.equal(resumed.resumeState, undefined);
    const reconciled = reopened.transition({
      taskId: active.id,
      toState: "RUNNING",
      expectedVersion: fenced[0]!.version,
      actor: "operator",
      reason: "Reconcile recovered worker externally",
    });
    assert.equal(reconciled.activeAssignmentId, undefined);
    assert.throws(() => reopened.recordWorkerResult({
      result: workerResult(active, "pre-recovery-worker"),
      expectedVersion: reconciled.version,
      actor: "worker",
    }), ConflictError);
  } finally {
    reopened.close();
  }
});

test("blocking a waiting task expires pending actions and preserves its recovery point", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  t.after(() => coordinator.close());
  let task = toRunning(coordinator, coordinator.createTask(createInput("blocked-approval")));
  task = coordinator.transition({
    taskId: task.id,
    toState: "AWAITING_HUMAN",
    expectedVersion: task.version,
    actor: "operator",
    reason: "Candidate review required",
  });
  const approval = coordinator.requestApproval({
    taskId: task.id,
    kind: "COMMIT",
    actionDigest: "candidate-digest",
    actor: "coordinator",
    expectedVersion: task.version,
  });
  task = coordinator.getTask(task.id)!;
  const blocked = coordinator.transition({
    taskId: task.id,
    toState: "BLOCKED",
    expectedVersion: task.version,
    actor: "reviewer",
    reason: "New evidence invalidated the candidate",
  });
  assert.equal(blocked.resumeState, "RUNNING");
  assert.equal(coordinator.store.getApproval(approval.id)?.status, "EXPIRED");
  const resumed = coordinator.transition({
    taskId: task.id,
    toState: "RUNNING",
    expectedVersion: blocked.version,
    actor: "operator",
    reason: "Reconcile and resume",
  });
  assert.equal(resumed.state, "RUNNING");
});

test("specifications are validated and direct READY transitions require exact approval", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    let task = coordinator.createTask(createInput());
    task = coordinator.transition({
      taskId: task.id,
      toState: "SPECIFYING",
      expectedVersion: task.version,
      actor: "specifier",
      reason: "Begin specification",
    });
    assert.throws(() => coordinator.submitSpecification({
      taskId: task.id,
      specification: { ...specification(), acceptance_criteria: [] },
      expectedVersion: task.version,
      actor: "specifier",
    }), ValidationError);
    task = coordinator.submitSpecification({
      taskId: task.id,
      specification: specification(),
      expectedVersion: task.version,
      actor: "specifier",
    });
    coordinator.requestApproval({
      taskId: task.id,
      kind: "SPECIFICATION",
      actor: "specifier",
      expectedVersion: task.version,
    });
    task = coordinator.getTask(task.id)!;
    assert.throws(() => coordinator.transition({
      taskId: task.id,
      toState: "READY",
      expectedVersion: task.version,
      actor: "operator",
      reason: "Bypass approval decision",
    }), ValidationError);
    assert.equal(coordinator.getTask(task.id)?.state, "AWAITING_SPEC_APPROVAL");
  } finally {
    coordinator.close();
  }
});

test("illegal transitions leave task state and audit history unchanged", (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    const task = coordinator.createTask(createInput());
    assert.throws(
      () => coordinator.transition({
        taskId: task.id,
        toState: "READY",
        expectedVersion: task.version,
        actor: "operator",
        reason: "Skip specification",
      }),
      ValidationError,
    );
    assert.deepEqual(coordinator.getTask(task.id), task);
    assert.equal(coordinator.getAudit(task.id).length, 1);
  } finally {
    coordinator.close();
  }
});

test("native steering service durably defers real coordinator receipts without a session", async (t) => {
  const coordinator = new Coordinator(databasePath(t));
  try {
    const task = coordinator.createTask(createInput());
    const service = new SteeringService(coordinator, new ActiveWorkerSessionRegistry());
    const event = await service.steer({
      taskId: task.id,
      clientKey: "native-without-session",
      intent: "steer",
      instruction: "Focus on verification",
      actor: "operator",
    });
    assert.equal(event.status, "DEFERRED");
    assert.ok(event.receivedAt);
    assert.equal(coordinator.store.listSteeringEvents(task.id).length, 1);
    assert.equal(coordinator.getTask(task.id)?.version, task.version + 2);
    assert.equal(coordinator.getAudit(task.id).at(-1)?.action, "steering.deferred");
  } finally {
    coordinator.close();
  }
});
