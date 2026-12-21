import assert from "node:assert/strict";
import test from "node:test";
import type { CommandResult, Evidence, Specification } from "../src/contracts.js";
import { ValidationError } from "../src/errors.js";
import {
  assertEvidenceIntegrity,
  buildShipClubEvidence,
  evaluateEndgame,
  hashEvidence,
  isEndgameSatisfied,
  redactEvidence,
  redactSensitive,
  verifyEvidenceIntegrity,
  withEvidenceIntegrity,
} from "../src/evidence.js";
import { validateEvidence } from "../src/ship-club.js";

type EvidenceOverrides = Omit<Partial<Evidence>, "criterionId" | "command"> & {
  criterionId?: string | undefined;
  command?: CommandResult | undefined;
};

function specification(): Specification {
  return {
    schema_version: "1.0",
    id: "spec-evidence",
    title: "Evidence mapping",
    problem: "Completion claims need proof.",
    outcome: "Only independently observed results satisfy the endgame.",
    acceptance_criteria: [
      { id: "AC-1", statement: "The test suite passes.", verification: ["Run npm test."] },
    ],
  };
}

function command(exitCode = 0, stdout = "ok"): CommandResult {
  return {
    argv: ["npm", "test"],
    cwd: "/workspace",
    exitCode,
    stdout,
    stderr: "",
    startedAt: "2026-01-01T00:00:00.000Z",
    durationMs: 100,
    timedOut: false,
  };
}

function observed(overrides: EvidenceOverrides = {}): Evidence {
  return {
    schemaVersion: 1,
    id: "ev-command",
    taskId: "task-1",
    criterionId: "AC-1",
    classification: "OBSERVED_COMMAND",
    source: "test-runner",
    timestamp: "2026-01-01T00:00:01.000Z",
    environment: {},
    result: "PASSED",
    limitations: [],
    redactionStatus: "NOT_REQUIRED",
    command: command(),
    summary: "npm test passed",
    ...overrides,
  } as Evidence;
}

function finalCheck(overrides: EvidenceOverrides = {}): Evidence {
  return observed({
    id: "ev-final",
    criterionId: undefined,
    summary: "Final npm test passed",
    ...overrides,
  });
}

function cleanReview(overrides: EvidenceOverrides = {}): Evidence {
  return {
    schemaVersion: 1,
    id: "ev-review",
    taskId: "task-1",
    classification: "REVIEWER_FINDING",
    source: "independent-reviewer",
    timestamp: "2026-01-01T00:00:02.000Z",
    environment: {},
    result: "PASSED",
    limitations: [],
    redactionStatus: "NOT_REQUIRED",
    summary: "Independent review found no blocking issues",
    ...overrides,
  } as Evidence;
}

test("builds and validates a verified pair from observed commands and independent review", () => {
  const spec = specification();
  const result = buildShipClubEvidence(spec, [observed(), finalCheck(), cleanReview()]);
  assert.equal(result.status, "verified");
  assert.equal(result.criteria[0]?.status, "verified");
  assert.equal(result.criteria[0]?.evidence[0]?.type, "command");
  assert.deepEqual(result.checks[0], {
    command: "npm test",
    status: "passed",
    exit_code: 0,
    summary: "Final npm test passed",
  });
  assert.equal(result.review.status, "clean");
  assert.equal(validateEvidence(result, spec).spec_id, spec.id);
  assert.equal(isEndgameSatisfied(spec, [observed(), finalCheck(), cleanReview()]), true);
});

test("agent claims and unsupported manual evidence never satisfy the endgame", () => {
  const claim = observed({
    id: "ev-claim",
    classification: "AGENT_CLAIM",
    summary: "I ran the tests and reviewed everything",
  });
  const manual = observed({
    id: "ev-manual",
    classification: "HUMAN_DECISION",
    command: undefined,
    result: "PASSED",
    summary: "A person approved the result",
  });
  const result = evaluateEndgame(specification(), [claim, manual, finalCheck(), cleanReview()]);
  assert.equal(result.status, "in_progress");
  assert.equal(result.criteria[0]?.status, "unverified");
  assert.equal(result.criteria[0]?.evidence.some((item) => item.type === "manual"), true);
  assert.equal(isEndgameSatisfied(specification(), [claim, finalCheck(), cleanReview()]), false);
});

test("missing observed evidence and missing final checks remain in progress", () => {
  const noCriterion = buildShipClubEvidence(specification(), [finalCheck(), cleanReview()]);
  assert.equal(noCriterion.status, "in_progress");
  assert.equal(noCriterion.criteria[0]?.status, "unverified");

  const noFinalCheck = buildShipClubEvidence(specification(), [observed(), cleanReview()]);
  assert.equal(noFinalCheck.status, "in_progress");
  assert.deepEqual(noFinalCheck.checks, []);

  const passedResultWithoutCommand = observed({ command: undefined });
  const unsupported = buildShipClubEvidence(specification(), [passedResultWithoutCommand, finalCheck(), cleanReview()]);
  assert.equal(unsupported.status, "in_progress");
  assert.equal(unsupported.criteria[0]?.status, "unverified");
});

test("failed commands and failed final checks cannot verify", () => {
  const failedCriterion = observed({ result: "FAILED", command: command(1, "failure"), summary: "npm test failed" });
  const result = buildShipClubEvidence(specification(), [failedCriterion, finalCheck(), cleanReview()]);
  assert.equal(result.status, "in_progress");
  assert.equal(result.criteria[0]?.status, "failed");

  const failedFinal = finalCheck({ result: "FAILED", command: command(2), summary: "Final check failed" });
  const finalResult = buildShipClubEvidence(specification(), [observed(), failedFinal, cleanReview()]);
  assert.equal(finalResult.status, "in_progress");
  assert.equal(finalResult.checks[0]?.status, "failed");
  assert.equal(finalResult.checks[0]?.exit_code, 2);
});

test("review rejection produces findings and prevents verification", () => {
  const rejected = cleanReview({
    result: "FAILED",
    summary: "Blocking regression in error handling",
    environment: { severity: "blocker", location: "src/login.ts:20" },
  });
  const result = buildShipClubEvidence(specification(), [observed(), finalCheck(), rejected]);
  assert.equal(result.status, "in_progress");
  assert.equal(result.review.status, "changes_requested");
  assert.deepEqual(result.review.findings, [{
    severity: "blocker",
    summary: "Blocking regression in error handling",
    location: "src/login.ts:20",
  }]);
});

test("review from the command source is not independent", () => {
  const selfReview = cleanReview({ source: "test-runner" });
  const result = buildShipClubEvidence(specification(), [observed(), finalCheck(), selfReview]);
  assert.equal(result.status, "in_progress");
  assert.equal(result.review.status, "not_run");
  assert.match(result.limitations?.join(" ") ?? "", /not treated as independent/);

  const explicitlyApproved = buildShipClubEvidence(
    specification(),
    [observed(), finalCheck(), cleanReview()],
    { independentReviewSources: ["independent-reviewer"] },
  );
  assert.equal(explicitlyApproved.status, "verified");
});

test("blocked observations produce blockers instead of verification", () => {
  const blocked = observed({ result: "BLOCKED", summary: "Test environment unavailable" });
  const result = buildShipClubEvidence(specification(), [blocked, finalCheck(), cleanReview()]);
  assert.equal(result.status, "blocked");
  assert.deepEqual(result.blockers, ["Test environment unavailable"]);
  assert.equal(result.criteria[0]?.status, "unverified");
});

test("redacts common tokens, private keys, assignments, and configured values", () => {
  const privateKey = "-----BEGIN PRIVATE KEY-----\nsecret-key-material\n-----END PRIVATE KEY-----";
  const input = `github=ghp_1234567890abcdefghij api_key="configured-secret" Bearer abc.def-123\n${privateKey}`;
  const output = redactSensitive(input, ["configured-secret"]);
  assert.equal(output.includes("ghp_1234567890abcdefghij"), false);
  assert.equal(output.includes("configured-secret"), false);
  assert.equal(output.includes("secret-key-material"), false);
  assert.equal(output.includes("abc.def-123"), false);
  assert.equal(output.includes("[REDACTED_PRIVATE_KEY]"), true);
});

test("redacts observed evidence and refreshes its integrity hash", () => {
  const original = withEvidenceIntegrity(observed({
    summary: "Token ghp_1234567890abcdefghij and customer-value",
    environment: { API_TOKEN: "plain-environment-secret", region: "local" },
    command: command(0, "customer-value"),
  }));
  const redacted = redactEvidence(original, ["customer-value"]);
  assert.equal(redacted.redactionStatus, "REDACTED");
  assert.equal(redacted.summary.includes("ghp_1234567890abcdefghij"), false);
  assert.equal(redacted.summary.includes("customer-value"), false);
  assert.equal(redacted.environment.API_TOKEN, "[REDACTED]");
  assert.equal(redacted.command?.stdout, "[REDACTED]");
  assert.equal(verifyEvidenceIntegrity(redacted), true);
  assert.doesNotThrow(() => assertEvidenceIntegrity(redacted));

  redacted.summary = "tampered";
  assert.equal(verifyEvidenceIntegrity(redacted), false);
  assert.throws(() => assertEvidenceIntegrity(redacted), ValidationError);
});

test("integrity hashes cover evidence content but exclude the hash field", () => {
  const record = observed();
  const hashed = withEvidenceIntegrity(record);
  assert.equal(hashEvidence(hashed), hashEvidence(record));
  assert.equal(verifyEvidenceIntegrity(hashed), true);

  const result = buildShipClubEvidence(specification(), [
    { ...hashed, summary: "tampered" },
    finalCheck(),
    cleanReview(),
  ]);
  assert.equal(result.status, "blocked");
  assert.match(result.blockers?.join(" ") ?? "", /failed integrity verification/);
  assert.equal(result.criteria[0]?.status, "unverified");
});

test("derived evidence redacts command output references and summaries", () => {
  const secret = "deployment-credential";
  const result = buildShipClubEvidence(
    specification(),
    [
      observed({ summary: `Passed with ${secret}`, artifactReference: `artifact-${secret}` }),
      finalCheck({ summary: `Final check ${secret}` }),
      cleanReview(),
    ],
    { configuredValues: [secret] },
  );
  assert.equal(result.status, "verified");
  assert.equal(JSON.stringify(result).includes(secret), false);
});
