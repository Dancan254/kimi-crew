import type { ShipClubEvidence, Specification } from "./contracts.js";
import { ConflictError, ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";

export const SHIP_CLUB_VERSION = "0.4.1" as const;

const SPECIFICATION_FIELDS = new Set([
  "schema_version",
  "id",
  "title",
  "problem",
  "outcome",
  "acceptance_criteria",
  "non_goals",
  "constraints",
  "risk",
  "skill_preferences",
]);
const CRITERION_FIELDS = new Set(["id", "statement", "verification"]);
const RISK_FIELDS = new Set(["level", "areas", "rollout", "rollback"]);
const SKILL_PREFERENCE_FIELDS = new Set(["prefer", "avoid"]);
const EVIDENCE_FIELDS = new Set([
  "schema_version",
  "spec_id",
  "status",
  "criteria",
  "checks",
  "review",
  "baseline",
  "limitations",
  "blockers",
]);
const EVIDENCE_CRITERION_FIELDS = new Set(["id", "status", "evidence"]);
const EVIDENCE_ITEM_FIELDS = new Set(["type", "summary", "reference"]);
const CHECK_FIELDS = new Set(["command", "status", "exit_code", "summary"]);
const REVIEW_FIELDS = new Set(["status", "findings"]);
const FINDING_FIELDS = new Set(["severity", "summary", "location"]);

function fail(path: string, message: string): never {
  throw new ValidationError(`${path}: ${message}`);
}

function record(value: unknown, path: string, allowedFields: ReadonlySet<string>): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    fail(path, "must be an object");
  }
  const result = value as Record<string, unknown>;
  for (const key of Object.keys(result)) {
    if (!allowedFields.has(key)) {
      fail(`${path}.${key}`, "unknown field");
    }
  }
  return result;
}

function string(value: unknown, path: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    fail(path, "must be a nonblank string");
  }
  return value;
}

function stringArray(value: unknown, path: string, requireNonempty = false): string[] {
  if (!Array.isArray(value) || (requireNonempty && value.length === 0)) {
    fail(path, requireNonempty ? "must be a nonempty array" : "must be an array");
  }
  value.forEach((item, index) => string(item, `${path}[${index}]`));
  return value as string[];
}

function oneOf<T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== "string" || !values.includes(value as T)) {
    fail(path, `must be one of: ${values.join(", ")}`);
  }
  return value as T;
}

function optionalString(value: unknown, path: string): void {
  if (value !== undefined) {
    string(value, path);
  }
}

export function validateSpecification(value: unknown): Specification {
  const specification = record(value, "specification", SPECIFICATION_FIELDS);
  if (specification.schema_version !== "1.0") {
    fail("specification.schema_version", 'must be "1.0"');
  }
  string(specification.id, "specification.id");
  string(specification.title, "specification.title");
  string(specification.problem, "specification.problem");
  string(specification.outcome, "specification.outcome");

  if (!Array.isArray(specification.acceptance_criteria) || specification.acceptance_criteria.length === 0) {
    fail("specification.acceptance_criteria", "must be a nonempty array");
  }
  const criterionIds = new Set<string>();
  specification.acceptance_criteria.forEach((item, index) => {
    const path = `specification.acceptance_criteria[${index}]`;
    const criterion = record(item, path, CRITERION_FIELDS);
    const id = string(criterion.id, `${path}.id`);
    if (!/^AC-[1-9]\d*$/.test(id)) {
      fail(`${path}.id`, "must match AC-<positive integer>");
    }
    if (criterionIds.has(id)) {
      fail(`${path}.id`, `duplicate criterion ID ${id}`);
    }
    criterionIds.add(id);
    string(criterion.statement, `${path}.statement`);
    stringArray(criterion.verification, `${path}.verification`, true);
  });

  if (specification.non_goals !== undefined) {
    stringArray(specification.non_goals, "specification.non_goals");
  }
  if (specification.constraints !== undefined) {
    stringArray(specification.constraints, "specification.constraints");
  }
  if (specification.risk !== undefined) {
    const risk = record(specification.risk, "specification.risk", RISK_FIELDS);
    oneOf(risk.level, "specification.risk.level", ["low", "medium", "high"] as const);
    if (risk.areas !== undefined) {
      stringArray(risk.areas, "specification.risk.areas");
    }
    optionalString(risk.rollout, "specification.risk.rollout");
    optionalString(risk.rollback, "specification.risk.rollback");
  }
  if (specification.skill_preferences !== undefined) {
    const preferences = record(
      specification.skill_preferences,
      "specification.skill_preferences",
      SKILL_PREFERENCE_FIELDS,
    );
    if (preferences.prefer !== undefined) {
      stringArray(preferences.prefer, "specification.skill_preferences.prefer");
    }
    if (preferences.avoid !== undefined) {
      stringArray(preferences.avoid, "specification.skill_preferences.avoid");
    }
  }
  return value as Specification;
}

function validateChecks(value: unknown, path: string): void {
  if (!Array.isArray(value)) {
    fail(path, "must be an array");
  }
  value.forEach((item, index) => {
    const checkPath = `${path}[${index}]`;
    const check = record(item, checkPath, CHECK_FIELDS);
    string(check.command, `${checkPath}.command`);
    const status = oneOf(check.status, `${checkPath}.status`, ["not_run", "failed", "passed"] as const);
    optionalString(check.summary, `${checkPath}.summary`);
    if (status === "passed") {
      if (check.exit_code !== 0) {
        fail(`${checkPath}.exit_code`, "must be 0 for a passed check");
      }
    } else if (status === "failed") {
      if (typeof check.exit_code !== "number" || !Number.isInteger(check.exit_code) || check.exit_code === 0) {
        fail(`${checkPath}.exit_code`, "must be a nonzero integer for a failed check");
      }
    } else if (check.exit_code !== undefined) {
      fail(`${checkPath}.exit_code`, "must be absent for a check that was not run");
    }
  });
}

export function validateEvidence(value: unknown, specificationValue: Specification): ShipClubEvidence {
  const specification = validateSpecification(specificationValue);
  const evidence = record(value, "evidence", EVIDENCE_FIELDS);
  if (evidence.schema_version !== "1.0") {
    fail("evidence.schema_version", 'must be "1.0"');
  }
  const specId = string(evidence.spec_id, "evidence.spec_id");
  if (specId !== specification.id) {
    fail("evidence.spec_id", "must match the specification ID");
  }
  const status = oneOf(evidence.status, "evidence.status", ["in_progress", "blocked", "verified"] as const);

  if (!Array.isArray(evidence.criteria)) {
    fail("evidence.criteria", "must be an array");
  }
  const expectedCriteria = new Set(specification.acceptance_criteria.map((criterion) => criterion.id));
  const actualCriteria = new Set<string>();
  evidence.criteria.forEach((item, index) => {
    const path = `evidence.criteria[${index}]`;
    const criterion = record(item, path, EVIDENCE_CRITERION_FIELDS);
    const id = string(criterion.id, `${path}.id`);
    if (!expectedCriteria.has(id as `AC-${number}`)) {
      fail(`${path}.id`, `criterion ${id} is not present in the specification`);
    }
    if (actualCriteria.has(id)) {
      fail(`${path}.id`, `duplicate criterion ID ${id}`);
    }
    actualCriteria.add(id);
    const criterionStatus = oneOf(criterion.status, `${path}.status`, ["unverified", "failed", "verified"] as const);
    if (!Array.isArray(criterion.evidence)) {
      fail(`${path}.evidence`, "must be an array");
    }
    if (criterionStatus === "verified" && criterion.evidence.length === 0) {
      fail(`${path}.evidence`, "verified criteria require concrete evidence");
    }
    criterion.evidence.forEach((evidenceItem, evidenceIndex) => {
      const itemPath = `${path}.evidence[${evidenceIndex}]`;
      const concrete = record(evidenceItem, itemPath, EVIDENCE_ITEM_FIELDS);
      oneOf(concrete.type, `${itemPath}.type`, ["test", "command", "end_to_end", "review", "manual"] as const);
      string(concrete.summary, `${itemPath}.summary`);
      optionalString(concrete.reference, `${itemPath}.reference`);
    });
  });
  if (actualCriteria.size !== expectedCriteria.size) {
    const missing = [...expectedCriteria].filter((id) => !actualCriteria.has(id));
    fail("evidence.criteria", `missing criteria: ${missing.join(", ")}`);
  }

  validateChecks(evidence.checks, "evidence.checks");
  if (evidence.baseline !== undefined) {
    validateChecks(evidence.baseline, "evidence.baseline");
  }

  const review = record(evidence.review, "evidence.review", REVIEW_FIELDS);
  const reviewStatus = oneOf(review.status, "evidence.review.status", ["not_run", "clean", "changes_requested"] as const);
  if (!Array.isArray(review.findings)) {
    fail("evidence.review.findings", "must be an array");
  }
  let hasBlockingFinding = false;
  review.findings.forEach((item, index) => {
    const path = `evidence.review.findings[${index}]`;
    const finding = record(item, path, FINDING_FIELDS);
    const severity = oneOf(finding.severity, `${path}.severity`, ["blocker", "major", "minor", "nit"] as const);
    string(finding.summary, `${path}.summary`);
    optionalString(finding.location, `${path}.location`);
    hasBlockingFinding ||= severity === "blocker" || severity === "major";
  });
  if (reviewStatus === "clean" && hasBlockingFinding) {
    fail("evidence.review.findings", "a clean review cannot contain blocker or major findings");
  }
  if (reviewStatus === "changes_requested" && review.findings.length === 0) {
    fail("evidence.review.findings", "changes_requested requires at least one finding");
  }
  if (reviewStatus === "not_run" && review.findings.length !== 0) {
    fail("evidence.review.findings", "a review that was not run cannot contain findings");
  }

  if (evidence.limitations !== undefined) {
    stringArray(evidence.limitations, "evidence.limitations");
  }
  if (evidence.blockers !== undefined) {
    stringArray(evidence.blockers, "evidence.blockers");
  }
  if (status === "blocked" && (!Array.isArray(evidence.blockers) || evidence.blockers.length === 0)) {
    fail("evidence.blockers", "blocked evidence requires at least one blocker");
  }
  if (status === "verified") {
    if (actualCriteria.size === 0 || evidence.criteria.some((item) => (item as { status: string }).status !== "verified")) {
      fail("evidence.criteria", "verified evidence requires every criterion to be verified");
    }
    if (!Array.isArray(evidence.checks) || evidence.checks.length === 0) {
      fail("evidence.checks", "verified evidence requires final checks");
    }
    if (evidence.checks.some((item) => (item as { status: string }).status !== "passed")) {
      fail("evidence.checks", "verified evidence requires every final check to pass");
    }
    if (reviewStatus !== "clean") {
      fail("evidence.review.status", "verified evidence requires a clean review");
    }
  }
  return value as ShipClubEvidence;
}

export function hashSpecification(value: Specification): string {
  return stableHash(validateSpecification(value));
}

export function assertSpecificationUnchanged(value: Specification, approvedHash: string): void {
  if (hashSpecification(value) !== approvedHash) {
    throw new ConflictError("Specification does not match the approved specification hash");
  }
}

export function freezeSpecification(value: Specification): Readonly<Specification> {
  const specification = validateSpecification(value);
  const freeze = (item: unknown): void => {
    if (item !== null && typeof item === "object" && !Object.isFrozen(item)) {
      for (const child of Object.values(item)) {
        freeze(child);
      }
      Object.freeze(item);
    }
  };
  freeze(specification);
  return specification;
}
