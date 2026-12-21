import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { Coordinator } from "../src/coordinator.js";
import { stableHash } from "../src/ids.js";
import { formatReferenceDemoResult, runReferenceDemo } from "../src/reference-demo.js";
import { validateEvidence } from "../src/ship-club.js";

const execute = promisify(execFile);
const generatorPath = "src/main/java/dev/kimicrew/fixtures/urlshortener/ShortCodeGenerator.java";

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

test("reference demo reproduces, atomically fixes, verifies, and durably recovers the fixture task", { timeout: 600_000 }, async (t) => {
  const temporaryRoot = await mkdtemp(join(tmpdir(), "kimi-crew-reference-test-"));
  t.after(async () => rm(temporaryRoot, { recursive: true, force: true }));
  const messages: string[] = [];
  const result = await runReferenceDemo({
    demoDirectory: join(temporaryRoot, "demo"),
    removeWorktree: true,
    logger: (message) => messages.push(message),
  });

  assert.equal(result.taskId, result.task.id);
  assert.equal(result.state, "AWAITING_HUMAN");
  assert.equal(result.task.state, "AWAITING_HUMAN");
  assert.equal(result.task.resumeState, "INDEPENDENT_REVIEW");
  assert.equal(result.version, 10);
  assert.equal(result.task.version, result.version);
  assert.deepEqual(result.changedFiles, [generatorPath]);
  assert.equal(result.baseline.length, 2);
  assert.notEqual(result.baseline[0]!.exitCode, 0);
  assert.equal(result.baseline[0]!.timedOut, false);
  assert.equal(result.baseline[1]!.exitCode, 0);
  assert.deepEqual(result.verification.map((command) => command.exitCode), [0, 0]);
  assert.ok(result.verification.every((command) => !command.timedOut));
  assert.match(result.baseline[0]!.stdout + result.baseline[0]!.stderr, /Tests run: 1, Failures: 1/);
  assert.deepEqual(result.endgameEvidence.criteria.map((criterion) => criterion.status), ["verified", "verified"]);
  assert.equal(result.endgameEvidence.review.status, "clean");
  assert.doesNotThrow(() => validateEvidence(result.endgameEvidence, result.task.specification!));

  const brokenMain = await readFile(join(result.repositoryPath, generatorPath), "utf8");
  assert.match(brokenMain, /sequence\.get\(\)/);
  assert.match(brokenMain, /awaitRaceWindow\(\)/);
  assert.doesNotMatch(brokenMain, /getAndIncrement/);
  assert.equal(await git(result.repositoryPath, "status", "--porcelain"), "");
  assert.equal(await git(result.repositoryPath, "rev-list", "--count", "HEAD"), "1");
  assert.equal(await git(result.repositoryPath, "branch", "--list", "crew/*"), "");

  const patch = await readFile(result.patchPath, "utf8");
  assert.match(patch, /^\+ {8}long next = sequence\.getAndIncrement\(\);$/m);
  assert.match(patch, /^- {8}long next = sequence\.get\(\);$/m);
  const persistedEvidence = JSON.parse(await readFile(join(result.evidenceDirectory, "evidence.json"), "utf8")) as unknown[];
  assert.ok(persistedEvidence.length >= 6);
  assert.ok(result.report.evidence.every((path) => existsSync(path)));
  assert.ok(result.task.evidenceIds.length >= 6);
  assert.equal(result.task.candidate?.patchHash.length, 64);
  assert.ok(result.task.candidate?.fingerprint);
  assert.equal(result.task.candidate?.attempt, 1);
  assert.equal(existsSync(result.worktreePath), false);

  const coordinator = new Coordinator(result.databasePath);
  try {
    const recovered = coordinator.getTask(result.taskId);
    assert.deepEqual(recovered, result.task);
    assert.equal(recovered!.approvedSpecificationHash, stableHash(recovered!.specification));
    const approvals = coordinator.store.listApprovals(result.taskId);
    assert.equal(approvals.length, 1);
    assert.equal(approvals[0]!.status, "APPROVED");
    assert.equal(approvals[0]!.actionDigest, stableHash(recovered!.specification));
    assert.deepEqual(recovered!.approvalIds, [approvals[0]!.id]);
    assert.deepEqual(coordinator.recover(), []);

    const transitions = coordinator.store.getTransitions(result.taskId);
    assert.deepEqual(transitions.map((entry) => entry.toState), [
      "INTAKE",
      "SPECIFYING",
      "AWAITING_SPEC_APPROVAL",
      "READY",
      "BASELINING",
      "RUNNING",
      "VERIFYING",
      "INDEPENDENT_REVIEW",
      "AWAITING_HUMAN",
    ]);
    assert.equal(transitions.at(-1)!.toVersion, result.version);
    const audit = coordinator.getAudit(result.taskId);
    assert.deepEqual(audit.map((entry) => entry.toVersion), Array.from({ length: result.version }, (_, index) => index + 1));
    assert.equal(result.task.workerIds.length, 2);
    assert.equal(coordinator.store.getWorkerResult(result.task.workerIds[0]!, 1)?.outcome, "COMPLETED");
    assert.equal(coordinator.store.getWorkerResult(result.task.workerIds[1]!, 1)?.changedFiles.length, 0);
    assert.deepEqual(coordinator.listEvidence(result.taskId), persistedEvidence);
    assert.deepEqual(
      result.task.evidenceIds,
      result.task.evidenceIds.map((id) => coordinator.getEvidence(id)?.id),
    );
  } finally {
    coordinator.close();
  }

  assert.equal(messages.length, 1);
  assert.equal(messages[0], formatReferenceDemoResult(result));
  assert.match(messages[0]!, new RegExp(result.taskId));
  assert.match(messages[0]!, /AWAITING_HUMAN/);
  assert.match(messages[0]!, /Blocked:/);
  assert.match(messages[0]!, /Evidence:/);
});
