import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ConflictError, PolicyError, ValidationError } from "../src/errors.js";
import {
  applyLearningProposal,
  LearningStore,
  type LearningProposalCandidate,
} from "../src/learning.js";

function candidate(preventionLevel: LearningProposalCandidate["preventionLevel"]): LearningProposalCandidate {
  return {
    preventionLevel,
    rationale: `Prevent the observed failure with ${preventionLevel}`,
    affectedFiles: ["src/example.ts"],
    verification: ["npm test -- example"],
    rollback: "Revert the proposed example change",
  };
}

async function fixture(t: import("node:test").TestContext): Promise<{ filePath: string; store: LearningStore }> {
  const directory = await mkdtemp(join(tmpdir(), "kimi-learning-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "learning.json");
  const store = new LearningStore(filePath, {
    authenticateHuman: ({ actor, credential }) => actor === "human-reviewer" && credential === "valid-token",
  });
  return { filePath, store };
}

async function correctionFor(store: LearningStore): Promise<string> {
  const correction = await store.captureCorrection({
    taskId: "task-1",
    evidenceReferences: ["evidence-command-1"],
    failureClass: "INCORRECT_NULL_HANDLING",
    instruction: "Reject null at the schema boundary",
    actor: "human-reviewer",
  });
  return correction.id;
}

test("corrections are immutable and evidence-linked and proposals prefer stronger prevention", async (t) => {
  const { store } = await fixture(t);
  const correction = await store.captureCorrection({
    taskId: "task-1",
    evidenceReferences: ["evidence-1", "evidence-2"],
    failureClass: "SCHEMA_GAP",
    instruction: "Validate the external payload",
    actor: "human-reviewer",
  });
  assert.deepEqual(correction.evidenceReferences, ["evidence-1", "evidence-2"]);
  assert.equal(Object.isFrozen(correction), true);
  assert.throws(() => { correction.instruction = "changed"; }, TypeError);

  const proposal = await store.generateProposal({
    taskId: "task-1",
    correctionIds: [correction.id],
    failureClass: correction.failureClass,
    candidates: [
      candidate("DOCUMENTATION"),
      candidate("SKILL"),
      candidate("TYPE"),
      candidate("STATIC_CHECK"),
      candidate("TEST"),
    ],
  });
  assert.equal(proposal.preventionLevel, "TEST");
  assert.equal(proposal.status, "PENDING");
  assert.equal(proposal.rationale.length > 0, true);
  assert.deepEqual(proposal.affectedFiles, ["src/example.ts"]);
  assert.deepEqual(proposal.verification, ["npm test -- example"]);
  assert.equal(proposal.rollback.length > 0, true);

  await assert.rejects(
    store.generateProposal({
      taskId: "task-1",
      correctionIds: [correction.id],
      failureClass: correction.failureClass,
      candidates: [{ ...candidate("DOCUMENTATION"), rollback: "" }],
    }),
    ValidationError,
  );
});

test("approval requires a current revision and authenticated human and decisions are idempotent", async (t) => {
  const { filePath, store } = await fixture(t);
  const correctionId = await correctionFor(store);
  const proposal = await store.generateProposal({
    taskId: "task-1",
    correctionIds: [correctionId],
    failureClass: "INCORRECT_NULL_HANDLING",
    candidates: [candidate("SCHEMA")],
  });
  const revised = await store.reviseProposal(proposal.id, proposal.revision, { rationale: "Use a boundary schema with explicit rejection" });
  await assert.rejects(
    store.approveProposal(proposal.id, {
      expectedRevision: proposal.revision,
      actor: "human-reviewer",
      credential: "valid-token",
      idempotencyKey: "stale-approval",
    }),
    ConflictError,
  );
  await assert.rejects(
    store.approveProposal(proposal.id, {
      expectedRevision: revised.revision,
      actor: "agent",
      credential: "valid-token",
      idempotencyKey: "agent-approval",
    }),
    PolicyError,
  );

  const input = {
    expectedRevision: revised.revision,
    actor: "human-reviewer",
    credential: "valid-token",
    idempotencyKey: "approval-1",
    note: "Verified against the captured evidence",
  };
  const approved = await store.approveProposal(proposal.id, input);
  assert.equal(approved.status, "APPROVED");
  assert.equal(approved.decision?.actor, "human-reviewer");
  const duplicate = await store.approveProposal(proposal.id, input);
  assert.equal(duplicate.status, "APPROVED");
  assert.equal((await store.listDecisions()).length, 1);

  const restarted = new LearningStore(filePath, {
    authenticateHuman: () => { throw new Error("a durable duplicate must not authenticate or mutate again"); },
  });
  const afterRestart = await restarted.approveProposal(proposal.id, input);
  assert.equal(afterRestart.id, proposal.id);
  assert.equal((await restarted.listDecisions()).length, 1);
});

test("rejection records only the decision and never invokes an applier", async (t) => {
  const { store } = await fixture(t);
  const correctionId = await correctionFor(store);
  const proposal = await store.generateProposal({
    taskId: "task-1",
    correctionIds: [correctionId],
    failureClass: "INCORRECT_NULL_HANDLING",
    candidates: [candidate("RUNTIME_ASSERTION")],
  });
  const externalTargets = {
    skill: "original skill",
    policy: "original policy",
    routine: "original routine",
    ci: "original CI",
  };
  const snapshot = structuredClone(externalTargets);
  let applications = 0;
  const applier = {
    apply: () => {
      applications += 1;
      externalTargets.skill = "autonomous mutation";
    },
  };

  const rejected = await store.rejectProposal(proposal.id, {
    expectedRevision: proposal.revision,
    actor: "human-reviewer",
    credential: "valid-token",
    idempotencyKey: "rejection-1",
    note: "Insufficient evidence",
  });
  assert.equal(rejected.status, "REJECTED");
  assert.equal(applications, 0);
  assert.deepEqual(externalTargets, snapshot);
  await assert.rejects(applyLearningProposal(rejected, applier), /Only an approved learning proposal/);
  assert.equal(applications, 0);
  assert.deepEqual(externalTargets, snapshot);
});
