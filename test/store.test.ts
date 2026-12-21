import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CONTRACT_VERSION, type Evidence, type SteeringEvent, type Task } from "../src/contracts.js";
import { redactEvidence, verifyEvidenceIntegrity, withEvidenceIntegrity } from "../src/evidence.js";
import { ConflictError } from "../src/errors.js";
import { newId, now } from "../src/ids.js";
import { SQLiteTaskStore, type MutationAudit } from "../src/store.js";

function databasePath(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "kimi-crew-store-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return join(directory, "crew.sqlite");
}

function makeTask(intakeKey = "intake-1"): Task {
  const at = now();
  return {
    schemaVersion: CONTRACT_VERSION,
    id: newId("task"),
    correlationId: newId("cor"),
    intakeKey,
    intakeHash: "canonical-input-hash",
    origin: { interface: "cli", actor: "tester" },
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src"] },
    objective: "Verify durable storage",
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
}

function audit(action: string): MutationAudit {
  return {
    action,
    actor: "tester",
    reason: `${action} test`,
    evidenceReference: "evidence://store-test",
  };
}

function steering(taskId: string, clientKey: string, sequence: number): SteeringEvent {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: newId("ste"),
    taskId,
    sequence,
    clientKey,
    intent: "queue",
    instruction: "Run after the active work",
    actor: "operator",
    status: "DEFERRED",
    receivedAt: now(),
  };
}

test("tasks, versions, transitions, and audits survive a real SQLite restart", (t) => {
  const path = databasePath(t);
  const first = new SQLiteTaskStore(path);
  const task = makeTask();
  first.createTask(task, audit("task.intake"));
  const changed = first.updateTask({ ...task, state: "SPECIFYING" }, 1, audit("task.transition"));
  assert.equal(changed.version, 2);
  assert.equal(first.getTransitions(task.id).length, 2);
  assert.equal(first.getAudit(task.id).length, 2);
  first.close();

  const reopened = new SQLiteTaskStore(path);
  try {
    assert.deepEqual(reopened.getTask(task.id), changed);
    assert.equal(reopened.getTaskByIntakeKey(task.intakeKey)?.id, task.id);
    assert.deepEqual(reopened.listTasks(), [changed]);
    const records = reopened.getAudit(task.id);
    assert.equal(records[1]?.actor, "tester");
    assert.equal(records[1]?.evidenceReference, "evidence://store-test");
    assert.equal(records[1]?.reason, "task.transition test");
  } finally {
    reopened.close();
  }
});

test("intake is idempotent by key and hash, and conflicting reuse is rejected", (t) => {
  const store = new SQLiteTaskStore(databasePath(t));
  try {
    const task = makeTask();
    const created = store.createTask(task, audit("task.intake"));
    const duplicate = store.createTask({ ...makeTask(), intakeKey: task.intakeKey }, audit("task.intake"));
    assert.deepEqual(duplicate, created);
    assert.equal(store.listTasks().length, 1);
    assert.throws(
      () => store.createTask({ ...makeTask(), intakeKey: task.intakeKey, intakeHash: "different" }, audit("task.intake")),
      ConflictError,
    );
  } finally {
    store.close();
  }
});

test("optimistic updates reject stale versions without writing an audit", (t) => {
  const store = new SQLiteTaskStore(databasePath(t));
  try {
    const task = store.createTask(makeTask(), audit("task.intake"));
    const current = store.updateTask({ ...task, state: "SPECIFYING" }, 1, audit("task.transition"));
    assert.throws(
      () => store.updateTask({ ...task, state: "CANCELLED" }, 1, audit("task.cancel")),
      ConflictError,
    );
    assert.deepEqual(store.getTask(task.id), current);
    assert.equal(store.getAudit(task.id).length, 2);
  } finally {
    store.close();
  }
});

test("steering events are contiguous, idempotent, and queued work is skipped on cancellation", (t) => {
  const store = new SQLiteTaskStore(databasePath(t));
  try {
    let task = store.createTask(makeTask(), audit("task.intake"));
    const queued = steering(task.id, "queue-1", 1);
    task = store.addSteeringEvent(
      { ...task, steeringIds: [queued.id] },
      queued,
      task.version,
      audit("steering.queue"),
    );
    const versionAfterQueue = task.version;
    const duplicate = store.addSteeringEvent(task, queued, 1, audit("steering.duplicate"));
    assert.equal(duplicate.version, versionAfterQueue);
    assert.equal(store.listSteeringEvents(task.id).length, 1);

    const second = steering(task.id, "queue-2", 2);
    task = store.addSteeringEvent(
      { ...task, steeringIds: [...task.steeringIds, second.id] },
      second,
      task.version,
      audit("steering.queue"),
    );
    assert.deepEqual(store.listSteeringEvents(task.id).map((event) => event.sequence), [1, 2]);

    task = store.updateTask({ ...task, state: "CANCELLED" }, task.version, audit("task.cancel"));
    assert.equal(task.state, "CANCELLED");
    assert.deepEqual(store.listSteeringEvents(task.id).map((event) => event.status), ["SKIPPED", "SKIPPED"]);
    assert.equal(store.getAudit(task.id).at(-1)?.action, "task.cancel");
  } finally {
    store.close();
  }
});

test("evidence records are durable, idempotent, and referenced by task ID", (t) => {
  const path = databasePath(t);
  const store = new SQLiteTaskStore(path);
  const task = store.createTask(makeTask(), audit("task.intake"));
  const evidence: Evidence = {
    schemaVersion: CONTRACT_VERSION,
    id: "evidence-1",
    taskId: task.id,
    criterionId: "AC-1",
    classification: "OBSERVED_COMMAND",
    source: "test-runner",
    timestamp: now(),
    environment: {},
    result: "PASSED",
    limitations: [],
    redactionStatus: "NOT_REQUIRED",
    summary: "Observed test passed",
  };
  const normalized = withEvidenceIntegrity(redactEvidence(evidence));
  assert.deepEqual(store.saveEvidence(evidence), normalized);
  assert.deepEqual(store.getEvidence(evidence.id), normalized);
  assert.deepEqual(store.listEvidence(task.id), [normalized]);
  assert.deepEqual(store.getTask(task.id)?.evidenceIds, [evidence.id]);
  const version = store.getTask(task.id)?.version;
  assert.deepEqual(store.saveEvidence(evidence), normalized);
  assert.equal(store.getTask(task.id)?.version, version);
  assert.throws(() => store.saveEvidence({ ...evidence, summary: "Changed" }), ConflictError);
  store.close();

  const reopened = new SQLiteTaskStore(path);
  try {
    assert.deepEqual(reopened.getEvidence(evidence.id), normalized);
    assert.deepEqual(reopened.listEvidence(task.id), [normalized]);
  } finally {
    reopened.close();
  }
});

test("native steering updates preserve receipt history and audit each lifecycle transition", (t) => {
  const store = new SQLiteTaskStore(databasePath(t));
  try {
    let task = store.createTask(makeTask(), audit("task.intake"));
    const received: SteeringEvent = { ...steering(task.id, "native-1", 1), status: "RECEIVED" };
    task = store.addSteeringEvent(
      { ...task, steeringIds: [received.id] },
      received,
      task.version,
      audit("steering.received"),
    );
    const submitted = store.updateSteeringEvent(
      { ...received, status: "SUBMITTED", submittedAt: now() },
      audit("steering.submitted"),
    );
    assert.equal(submitted.status, "SUBMITTED");
    const accepted = store.updateSteeringEvent(
      { ...submitted, status: "ACCEPTED", acceptedAt: now() },
      audit("steering.accepted"),
    );
    const observed = store.updateSteeringEvent(
      { ...accepted, status: "OBSERVED", observedAt: now() },
      audit("steering.observed"),
    );
    assert.equal(observed.status, "OBSERVED");
    assert.equal(observed.receivedAt, received.receivedAt);
    assert.equal(store.getAudit(task.id).length, 5);
    assert.throws(
      () => store.updateSteeringEvent({ ...observed, receivedAt: now() }, audit("steering.rewrite")),
      ConflictError,
    );

    const second: SteeringEvent = { ...steering(task.id, "native-2", 2), status: "RECEIVED" };
    task = store.getTask(task.id)!;
    store.addSteeringEvent(
      { ...task, steeringIds: [...task.steeringIds, second.id] },
      second,
      task.version,
      audit("steering.received"),
    );
    assert.throws(
      () => store.updateSteeringEvent({ ...second, status: "OBSERVED", observedAt: now() }, audit("steering.skip")),
      ConflictError,
    );
  } finally {
    store.close();
  }
});

test("raw tokens and private keys are redacted and rehashed before durable evidence writes", (t) => {
  const path = databasePath(t);
  const store = new SQLiteTaskStore(path);
  const task = store.createTask(makeTask(), audit("task.intake"));
  const token = "ghp_1234567890abcdefghij";
  const privateKey = "-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----";
  const evidence: Evidence = {
    schemaVersion: CONTRACT_VERSION,
    id: "sensitive-evidence",
    taskId: task.id,
    classification: "OBSERVED_COMMAND",
    source: "test-runner",
    timestamp: now(),
    environment: { API_TOKEN: "environment-secret" },
    result: "PASSED",
    limitations: [`Token ${token}`],
    redactionStatus: "NOT_REQUIRED",
    summary: `Credentials ${token} and ${privateKey}`,
  };
  const saved = store.saveEvidence(evidence);
  assert.equal(saved.redactionStatus, "REDACTED");
  assert.equal(verifyEvidenceIntegrity(saved), true);
  assert.equal(saved.summary.includes(token), false);
  assert.equal(saved.summary.includes("secret-key-material"), false);
  assert.equal(saved.environment.API_TOKEN, "[REDACTED]");
  const version = store.getTask(task.id)?.version;
  assert.deepEqual(store.saveEvidence(evidence), saved);
  assert.equal(store.getTask(task.id)?.version, version);
  store.close();

  const database = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = database.prepare("SELECT data FROM evidence").all() as unknown as Array<{ data: string }>;
    const serialized = rows.map((row) => row.data).join("\n");
    assert.equal(serialized.includes(token), false);
    assert.equal(serialized.includes("secret-key-material"), false);
    assert.equal(serialized.includes("environment-secret"), false);
    assert.equal(serialized.includes(saved.integrity!), true);
  } finally {
    database.close();
  }
});
