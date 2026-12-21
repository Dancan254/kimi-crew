import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  CONTRACT_VERSION,
  type ShipClubEvidence,
  type Specification,
  type WorkerAssignment,
} from "../src/contracts.js";
import { ShipClubEndgameVerifier } from "../src/ship-club-endgame.js";
import { FakeWorkerAdapter } from "../src/worker.js";

const specification: Specification = {
  schema_version: "1.0",
  id: "spec-real-endgame",
  title: "Real Endgame",
  problem: "A candidate needs independent final verification",
  outcome: "Ship Club verifies the candidate",
  acceptance_criteria: [{ id: "AC-1", statement: "The behavior works", verification: ["npm test"] }],
};

const verifiedEvidence: ShipClubEvidence = {
  schema_version: "1.0",
  spec_id: specification.id,
  status: "verified",
  criteria: [{ id: "AC-1", status: "verified", evidence: [{ type: "test", summary: "Acceptance check passed" }] }],
  checks: [{ command: "npm test", status: "passed", exit_code: 0 }],
  review: { status: "clean", findings: [] },
};

function assignment(worktreePath: string): WorkerAssignment {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "verification-1",
    taskId: "task-1",
    attempt: 1,
    role: "verification",
    objective: "Run Endgame",
    inputContext: ["Candidate SHA: abc123"],
    excludedContext: [],
    writableScope: [],
    requiredSkills: [],
    allowedTools: ["read-only"],
    approvalPolicy: "No commits or external delivery",
    budget: { maxWorkers: 1, maxRuntimeMs: 1000, maxRetries: 0 },
    timeoutMs: 1000,
    worktreePath,
    status: "RUNNING",
  };
}

async function fixture(t: TestContext, version = "0.6.1") {
  const root = await mkdtemp(join(tmpdir(), "kimi-crew-ship-club-endgame-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pluginRoot = join(root, "plugin");
  const artifactRoot = join(root, "artifacts");
  const worktree = join(root, "worktree");
  await mkdir(pluginRoot, { recursive: true });
  await mkdir(worktree);
  await writeFile(join(pluginRoot, "kimi.plugin.json"), JSON.stringify({ name: "ship-club-kimi", version }));
  return { root, pluginRoot, artifactRoot, worktree };
}

test("real Ship Club gate starts unverified and requires the worker to produce verified evidence", async (t) => {
  const { pluginRoot, artifactRoot, worktree } = await fixture(t);
  const worker = new FakeWorkerAdapter("ship-club-test", [async (input) => {
    const evidencePath = input.inputContext.find((line) => line.startsWith("Evidence document to update: "))!.slice(29);
    const seed = JSON.parse(await readFile(evidencePath, "utf8")) as ShipClubEvidence;
    assert.equal(seed.status, "in_progress");
    assert.equal(seed.checks.length, 0);
    assert.equal(seed.review.status, "not_run");
    assert.ok(input.requiredSkills.includes("ship-club-kimi:endgame"));
    assert.deepEqual(input.writableScope, [evidencePath]);
    await writeFile(evidencePath, JSON.stringify({ ...verifiedEvidence, limitations: ["Real plugin run"] }));
    return {
      schemaVersion: CONTRACT_VERSION,
      assignmentId: input.id,
      taskId: input.taskId,
      attempt: input.attempt,
      outcome: "COMPLETED",
      claims: [],
      observations: [],
      changedFiles: [],
      verification: [],
      blockers: [],
      limitations: [],
      summary: "Ship Club verified the candidate",
    };
  }]);
  const verifier = new ShipClubEndgameVerifier({ worker, pluginRoot, artifactRoot, expectedVersion: "0.6.1" });
  const result = await verifier.run({ assignment: assignment(worktree), specification, observedEvidence: verifiedEvidence });
  assert.equal(result.pluginVersion, "0.6.1");
  assert.equal(result.evidence.status, "verified");
  assert.equal(result.evidence.checks[0]?.command, "npm test");
  assert.match(result.workerResult.observations.at(-1)!, /Ship Club 0\.6\.1 returned verified/);
  assert.equal(worker.assignments.length, 1);
});

test("Ship Club gate rejects a pinned-version mismatch before invoking a worker", async (t) => {
  const { pluginRoot, artifactRoot, worktree } = await fixture(t, "0.4.1");
  const worker = new FakeWorkerAdapter("ship-club-test");
  const verifier = new ShipClubEndgameVerifier({ worker, pluginRoot, artifactRoot, expectedVersion: "0.6.1" });
  await assert.rejects(
    verifier.run({ assignment: assignment(worktree), specification, observedEvidence: verifiedEvidence }),
    (error: unknown) => (error as { code?: string }).code === "SHIP_CLUB_PLUGIN_VERSION_MISMATCH",
  );
  assert.equal(worker.assignments.length, 0);
});

test("Ship Club gate rejects an unverified evidence verdict", async (t) => {
  const { pluginRoot, artifactRoot, worktree } = await fixture(t);
  const worker = new FakeWorkerAdapter("ship-club-test", [async (input) => {
    const evidencePath = input.inputContext.find((line) => line.startsWith("Evidence document to update: "))!.slice(29);
    await writeFile(evidencePath, JSON.stringify({ ...verifiedEvidence, status: "in_progress" }));
    return {
      schemaVersion: CONTRACT_VERSION,
      assignmentId: input.id,
      taskId: input.taskId,
      attempt: input.attempt,
      outcome: "COMPLETED",
      claims: [],
      observations: [],
      changedFiles: [],
      verification: [],
      blockers: [],
      limitations: [],
      summary: "Endgame unfinished",
    };
  }]);
  const verifier = new ShipClubEndgameVerifier({ worker, pluginRoot, artifactRoot, expectedVersion: "0.6.1" });
  await assert.rejects(
    verifier.run({ assignment: assignment(worktree), specification, observedEvidence: verifiedEvidence }),
    (error: unknown) => (error as { code?: string }).code === "SHIP_CLUB_ENDGAME_NOT_VERIFIED",
  );
});
