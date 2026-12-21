import assert from "node:assert/strict";
import test from "node:test";
import type { ShipClubEvidence, Specification } from "../src/contracts.js";
import { ConflictError, ValidationError } from "../src/errors.js";
import {
  assertSpecificationUnchanged,
  freezeSpecification,
  hashSpecification,
  validateEvidence,
  validateSpecification,
} from "../src/ship-club.js";

function specification(): Specification {
  return {
    schema_version: "1.0",
    id: "spec-login",
    title: "Login",
    problem: "Users cannot sign in.",
    outcome: "Users can sign in with valid credentials.",
    acceptance_criteria: [
      {
        id: "AC-1",
        statement: "Valid credentials create a session.",
        verification: ["Run the login integration test."],
      },
    ],
    non_goals: ["Password reset"],
    constraints: ["Preserve the existing API"],
    risk: { level: "medium", areas: ["authentication"], rollout: "Gradual", rollback: "Disable login" },
    skill_preferences: { prefer: ["testing"], avoid: ["mock-only"] },
  };
}

function verifiedEvidence(): ShipClubEvidence {
  return {
    schema_version: "1.0",
    spec_id: "spec-login",
    status: "verified",
    criteria: [
      {
        id: "AC-1",
        status: "verified",
        evidence: [{ type: "test", summary: "Login integration test passed", reference: "evidence-1" }],
      },
    ],
    checks: [{ command: "npm test", status: "passed", exit_code: 0, summary: "All tests passed" }],
    review: { status: "clean", findings: [{ severity: "nit", summary: "Optional wording suggestion" }] },
    baseline: [{ command: "npm test", status: "failed", exit_code: 1 }],
    limitations: ["Coverage is limited to the local environment"],
  };
}

test("accepts a valid verified specification and evidence pair", () => {
  const spec = validateSpecification(specification());
  const evidence = validateEvidence(verifiedEvidence(), spec);
  assert.equal(evidence.status, "verified");
});

test("rejects malformed specifications", async (t) => {
  const cases: Array<{ name: string; mutate: (value: any) => void }> = [
    { name: "wrong schema version", mutate: (value) => { value.schema_version = "2.0"; } },
    { name: "unknown field", mutate: (value) => { value.unexpected = true; } },
    { name: "unknown nested field", mutate: (value) => { value.risk.unexpected = true; } },
    { name: "blank title", mutate: (value) => { value.title = " \n"; } },
    { name: "blank outcome", mutate: (value) => { value.outcome = ""; } },
    { name: "invalid criterion ID", mutate: (value) => { value.acceptance_criteria[0].id = "login"; } },
    { name: "zero criterion ID", mutate: (value) => { value.acceptance_criteria[0].id = "AC-0"; } },
    { name: "duplicate criterion", mutate: (value) => { value.acceptance_criteria.push(value.acceptance_criteria[0]); } },
    { name: "no criteria", mutate: (value) => { value.acceptance_criteria = []; } },
    { name: "no verification", mutate: (value) => { value.acceptance_criteria[0].verification = []; } },
    { name: "blank verification", mutate: (value) => { value.acceptance_criteria[0].verification = [" "]; } },
    { name: "blank non-goal", mutate: (value) => { value.non_goals = [""]; } },
    { name: "invalid risk", mutate: (value) => { value.risk.level = "critical"; } },
  ];
  for (const item of cases) {
    await t.test(item.name, () => {
      const value = structuredClone(specification());
      item.mutate(value);
      assert.throws(() => validateSpecification(value), ValidationError);
    });
  }
});

test("rejects evidence with a mismatched or incomplete criterion set", async (t) => {
  const cases: Array<{ name: string; mutate: (value: any) => void }> = [
    { name: "wrong schema", mutate: (value) => { value.schema_version = "2.0"; } },
    { name: "unknown field", mutate: (value) => { value.extra = true; } },
    { name: "wrong spec ID", mutate: (value) => { value.spec_id = "spec-other"; } },
    { name: "missing criterion", mutate: (value) => { value.criteria = []; } },
    { name: "unknown criterion", mutate: (value) => { value.criteria[0].id = "AC-2"; } },
    { name: "duplicate criterion", mutate: (value) => { value.criteria.push(value.criteria[0]); } },
    { name: "unknown evidence field", mutate: (value) => { value.criteria[0].evidence[0].extra = true; } },
    { name: "verified without concrete evidence", mutate: (value) => { value.criteria[0].evidence = []; } },
    { name: "blank evidence summary", mutate: (value) => { value.criteria[0].evidence[0].summary = " "; } },
  ];
  for (const item of cases) {
    await t.test(item.name, () => {
      const value = structuredClone(verifiedEvidence());
      item.mutate(value);
      assert.throws(() => validateEvidence(value, specification()), ValidationError);
    });
  }
});

test("enforces final check exit codes", () => {
  const passed = structuredClone(verifiedEvidence()) as any;
  passed.checks[0].exit_code = 1;
  assert.throws(() => validateEvidence(passed, specification()), ValidationError);

  const failed = structuredClone(verifiedEvidence()) as any;
  failed.status = "in_progress";
  failed.criteria[0].status = "failed";
  failed.checks[0] = { command: "npm test", status: "failed", exit_code: 0 };
  assert.throws(() => validateEvidence(failed, specification()), ValidationError);

  failed.checks[0].exit_code = 2;
  assert.equal(validateEvidence(failed, specification()).checks[0]?.status, "failed");
});

test("enforces review semantics", () => {
  const clean = structuredClone(verifiedEvidence()) as any;
  clean.review.findings.push({ severity: "major", summary: "Security issue" });
  assert.throws(() => validateEvidence(clean, specification()), ValidationError);

  const rejected = structuredClone(verifiedEvidence()) as any;
  rejected.status = "in_progress";
  rejected.review = { status: "changes_requested", findings: [] };
  assert.throws(() => validateEvidence(rejected, specification()), ValidationError);

  rejected.review.findings.push({ severity: "blocker", summary: "Regression" });
  assert.equal(validateEvidence(rejected, specification()).review.status, "changes_requested");
});

test("enforces blocked and verified status requirements", () => {
  const blocked = structuredClone(verifiedEvidence()) as any;
  blocked.status = "blocked";
  assert.throws(() => validateEvidence(blocked, specification()), ValidationError);
  blocked.blockers = ["Environment unavailable"];
  assert.equal(validateEvidence(blocked, specification()).status, "blocked");

  const noChecks = structuredClone(verifiedEvidence()) as any;
  noChecks.checks = [];
  assert.throws(() => validateEvidence(noChecks, specification()), ValidationError);

  const failedCheck = structuredClone(verifiedEvidence()) as any;
  failedCheck.checks[0] = { command: "npm test", status: "failed", exit_code: 1 };
  assert.throws(() => validateEvidence(failedCheck, specification()), ValidationError);

  const unverified = structuredClone(verifiedEvidence()) as any;
  unverified.criteria[0].status = "unverified";
  assert.throws(() => validateEvidence(unverified, specification()), ValidationError);

  const noReview = structuredClone(verifiedEvidence()) as any;
  noReview.review = { status: "not_run", findings: [] };
  assert.throws(() => validateEvidence(noReview, specification()), ValidationError);
});

test("hashes and freezes approved specifications", () => {
  const spec = specification();
  const hash = hashSpecification(spec);
  assert.match(hash, /^[a-f0-9]{64}$/);
  assertSpecificationUnchanged(spec, hash);

  const reordered = { ...spec, title: spec.title, acceptance_criteria: spec.acceptance_criteria };
  assert.equal(hashSpecification(reordered), hash);
  assert.equal(freezeSpecification(spec), spec);
  assert.ok(Object.isFrozen(spec.acceptance_criteria[0]));
  assert.throws(() => { spec.title = "Changed"; }, TypeError);

  const changed = structuredClone(reordered);
  changed.problem = "A different problem";
  assert.throws(() => assertSpecificationUnchanged(changed, hash), ConflictError);
});
