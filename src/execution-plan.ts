import { isAbsolute, relative, resolve } from "node:path";
import {
  CONTRACT_VERSION,
  type ExecutionPlan,
  type PlannedAcceptanceCheck,
  type Specification,
} from "./contracts.js";
import { ValidationError } from "./errors.js";

export function validateExecutionPlan(value: unknown, specification: Specification): ExecutionPlan {
  const plan = record(value, "executionPlan", ["schemaVersion", "kind", "acceptanceChecks", "commitMessage", "plannedAt", "planner"]);
  if (plan.schemaVersion !== CONTRACT_VERSION) throw new ValidationError("executionPlan.schemaVersion is unsupported");
  if (plan.kind !== "bug" && plan.kind !== "feature") throw new ValidationError("executionPlan.kind must be bug or feature");
  if (typeof plan.commitMessage !== "string" || !plan.commitMessage.trim() || plan.commitMessage.includes("\0") || plan.commitMessage.length > 200) {
    throw new ValidationError("executionPlan.commitMessage must be a nonempty string of at most 200 characters");
  }
  if (typeof plan.plannedAt !== "string" || !Number.isFinite(Date.parse(plan.plannedAt))) {
    throw new ValidationError("executionPlan.plannedAt must be a valid timestamp");
  }
  if (typeof plan.planner !== "string" || !plan.planner.trim()) {
    throw new ValidationError("executionPlan.planner must be a nonempty string");
  }
  if (!Array.isArray(plan.acceptanceChecks) || plan.acceptanceChecks.length === 0 || plan.acceptanceChecks.length > 40) {
    throw new ValidationError("executionPlan.acceptanceChecks must contain between 1 and 40 checks");
  }
  const criterionIds = new Set(specification.acceptance_criteria.map((criterion) => criterion.id));
  const covered = new Set<string>();
  const acceptanceChecks = plan.acceptanceChecks.map((value, index) => validateCheck(value, index, criterionIds));
  for (const check of acceptanceChecks) covered.add(check.criterionId);
  const missing = [...criterionIds].filter((id) => !covered.has(id));
  if (missing.length) throw new ValidationError(`executionPlan is missing checks for ${missing.join(", ")}`);
  return {
    schemaVersion: CONTRACT_VERSION,
    kind: plan.kind,
    acceptanceChecks,
    commitMessage: plan.commitMessage.trim(),
    plannedAt: plan.plannedAt,
    planner: plan.planner.trim(),
  };
}

function validateCheck(value: unknown, index: number, criterionIds: ReadonlySet<string>): PlannedAcceptanceCheck {
  const path = `executionPlan.acceptanceChecks[${index}]`;
  const check = record(value, path, ["criterionId", "argv", "cwd", "timeoutMs"]);
  if (typeof check.criterionId !== "string" || !criterionIds.has(check.criterionId as PlannedAcceptanceCheck["criterionId"])) {
    throw new ValidationError(`${path}.criterionId references an unknown criterion`);
  }
  if (!Array.isArray(check.argv) || check.argv.length === 0 || check.argv.length > 64 ||
    check.argv.some((part) => typeof part !== "string" || !part.trim() || part.includes("\0") || part.length > 2000)) {
    throw new ValidationError(`${path}.argv must be a bounded nonempty string array`);
  }
  let cwd: string | undefined;
  if (check.cwd !== undefined) {
    if (typeof check.cwd !== "string" || !check.cwd.trim() || check.cwd.includes("\0")) {
      throw new ValidationError(`${path}.cwd must be a nonempty relative path`);
    }
    const root = resolve("/workspace");
    const resolved = resolve(root, check.cwd);
    const rel = relative(root, resolved);
    if (isAbsolute(check.cwd) || rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
      throw new ValidationError(`${path}.cwd must stay inside the candidate worktree`);
    }
    cwd = check.cwd;
  }
  if (check.timeoutMs !== undefined && (!Number.isSafeInteger(check.timeoutMs) || (check.timeoutMs as number) < 1 || (check.timeoutMs as number) > 900_000)) {
    throw new ValidationError(`${path}.timeoutMs must be between 1 and 900000`);
  }
  return {
    criterionId: check.criterionId as PlannedAcceptanceCheck["criterionId"],
    argv: [...check.argv] as string[],
    ...(cwd === undefined ? {} : { cwd }),
    ...(check.timeoutMs === undefined ? {} : { timeoutMs: check.timeoutMs as number }),
  };
}

function record(value: unknown, path: string, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ValidationError(`${path} must be an object`);
  const result = value as Record<string, unknown>;
  const allowed = new Set(fields);
  for (const key of Object.keys(result)) if (!allowed.has(key)) throw new ValidationError(`${path}.${key} is not allowed`);
  return result;
}
