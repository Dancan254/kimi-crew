import type { Evidence, ShipClubEvidence, Specification } from "./contracts.js";
import { ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";
import { validateEvidence, validateSpecification } from "./ship-club.js";

const REDACTED = "[REDACTED]";
const PRIVATE_KEY_PATTERN = /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g;
const TOKEN_PATTERNS = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\b(?:sk|pk)-(?:ant-)?[A-Za-z0-9_-]{16,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
];
const SECRET_ASSIGNMENT_PATTERN = /((?:["']?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|authorization|credential|cookie)[A-Za-z0-9_-]*["']?)\s*[:=]\s*)(["']?)([^\s,"';}]+)(\2)/gi;
const SENSITIVE_ENVIRONMENT_KEY = /(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|authorization|credential|cookie)/i;

export interface EvidenceBuildOptions {
  configuredValues?: readonly string[];
  independentReviewSources?: readonly string[];
}

export function redactSensitive(value: string, configuredValues: readonly string[] = []): string {
  let redacted = value.replace(PRIVATE_KEY_PATTERN, "[REDACTED_PRIVATE_KEY]");
  for (const pattern of TOKEN_PATTERNS) {
    redacted = redacted.replace(pattern, REDACTED);
  }
  redacted = redacted.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`);
  redacted = redacted.replace(SECRET_ASSIGNMENT_PATTERN, (_match, prefix: string, quote: string) => {
    return `${prefix}${quote}${REDACTED}${quote}`;
  });
  const values = [...new Set(configuredValues.filter((item) => item.length > 0))].sort((a, b) => b.length - a.length);
  for (const configuredValue of values) {
    redacted = redacted.split(configuredValue).join(REDACTED);
  }
  return redacted;
}

export function hashEvidence(value: Evidence): string {
  const { integrity: _integrity, ...content } = value;
  return stableHash(content);
}

export function withEvidenceIntegrity(value: Evidence): Evidence {
  return { ...value, integrity: hashEvidence(value) };
}

export function verifyEvidenceIntegrity(value: Evidence): boolean {
  return value.integrity !== undefined && value.integrity === hashEvidence(value);
}

export function assertEvidenceIntegrity(value: Evidence): void {
  if (!verifyEvidenceIntegrity(value)) {
    throw new ValidationError(`Evidence ${value.id} has a missing or invalid integrity hash`);
  }
}

export function redactEvidence(value: Evidence, configuredValues: readonly string[] = []): Evidence {
  const redacted = structuredClone(value);
  let changed = false;
  const apply = (input: string, sensitive = false): string => {
    const output = sensitive && input.length > 0 ? REDACTED : redactSensitive(input, configuredValues);
    changed ||= output !== input;
    return output;
  };

  redacted.source = apply(redacted.source);
  redacted.summary = apply(redacted.summary);
  redacted.limitations = redacted.limitations.map((item) => apply(item));
  if (redacted.artifactReference !== undefined) {
    redacted.artifactReference = apply(redacted.artifactReference);
  }
  for (const [key, environmentValue] of Object.entries(redacted.environment)) {
    redacted.environment[key] = apply(environmentValue, SENSITIVE_ENVIRONMENT_KEY.test(key));
  }
  if (redacted.command !== undefined) {
    redacted.command.argv = redacted.command.argv.map((item) => apply(item));
    redacted.command.cwd = apply(redacted.command.cwd);
    redacted.command.stdout = apply(redacted.command.stdout);
    redacted.command.stderr = apply(redacted.command.stderr);
  }
  if (changed) {
    redacted.redactionStatus = "REDACTED";
    if (redacted.integrity !== undefined) {
      redacted.integrity = hashEvidence(redacted);
    }
  }
  return redacted;
}

function commandPassed(record: Evidence): boolean {
  return record.classification === "OBSERVED_COMMAND"
    && record.result === "PASSED"
    && record.command !== undefined
    && !record.command.timedOut
    && record.command.exitCode === 0;
}

function commandFailed(record: Evidence): boolean {
  return record.classification === "OBSERVED_COMMAND"
    && record.command !== undefined
    && (record.result === "FAILED" || record.command.timedOut || record.command.exitCode !== 0);
}

function reference(record: Evidence): string {
  return record.artifactReference ?? record.id;
}

function summary(record: Evidence): string {
  return record.summary.trim().length > 0 ? record.summary : `Observation ${record.id}`;
}

function formatCommand(argv: string[]): string {
  return argv.map((argument) => /^[A-Za-z0-9_./:=@%-]+$/.test(argument) ? argument : JSON.stringify(argument)).join(" ");
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function buildShipClubEvidence(
  specificationValue: Specification,
  records: readonly Evidence[],
  options: EvidenceBuildOptions = {},
): ShipClubEvidence {
  const specification = validateSpecification(specificationValue);
  const configuredValues = options.configuredValues ?? [];
  const blockers: string[] = [];
  const limitations: string[] = [];
  const usable: Evidence[] = [];

  for (const original of records) {
    if (original.classification === "AGENT_CLAIM") {
      continue;
    }
    if (original.integrity !== undefined && !verifyEvidenceIntegrity(original)) {
      blockers.push(`Evidence ${original.id} failed integrity verification`);
      continue;
    }
    const record = redactEvidence(original, configuredValues);
    usable.push(record);
    limitations.push(...record.limitations);
    if (record.result === "BLOCKED") {
      blockers.push(summary(record));
    }
  }

  const commandSources = new Set(
    usable.filter((record) => record.classification === "OBSERVED_COMMAND").map((record) => record.source),
  );
  const allowedReviewSources = options.independentReviewSources === undefined
    ? undefined
    : new Set(options.independentReviewSources);
  const isIndependentReview = (record: Evidence): boolean => {
    return !commandSources.has(record.source)
      && (allowedReviewSources === undefined || allowedReviewSources.has(record.source));
  };

  const criteria: ShipClubEvidence["criteria"] = specification.acceptance_criteria.map((criterion) => {
    const relevant = usable.filter((record) => record.criterionId === criterion.id);
    const concrete: ShipClubEvidence["criteria"][number]["evidence"] = [];
    for (const record of relevant) {
      if (record.classification === "OBSERVED_COMMAND" && record.command !== undefined) {
        concrete.push({ type: "command", summary: summary(record), reference: reference(record) });
      } else if (record.classification === "REVIEWER_FINDING") {
        concrete.push({ type: "review", summary: summary(record), reference: reference(record) });
      } else if (record.classification === "HUMAN_DECISION") {
        concrete.push({ type: "manual", summary: summary(record), reference: reference(record) });
      }
    }
    const observedCommands = relevant.filter((record) => record.classification === "OBSERVED_COMMAND" && record.command !== undefined);
    const status = observedCommands.some(commandFailed)
      ? "failed"
      : observedCommands.some(commandPassed)
        ? "verified"
        : "unverified";
    return { id: criterion.id as string, status, evidence: concrete };
  });

  const checks: ShipClubEvidence["checks"] = [];
  for (const record of usable) {
    if (record.classification !== "OBSERVED_COMMAND" || record.criterionId !== undefined || record.command === undefined) {
      continue;
    }
    const command = record.command;
    const base = {
      command: formatCommand(command.argv),
      summary: summary(record),
    };
    if (record.result === "BLOCKED" || record.result === "INFORMATIONAL") {
      checks.push({ ...base, status: "not_run" });
    } else if (commandFailed(record)) {
      checks.push({ ...base, status: "failed", exit_code: command.exitCode === 0 ? 124 : command.exitCode });
    } else if (commandPassed(record)) {
      checks.push({ ...base, status: "passed", exit_code: 0 });
    } else {
      checks.push({ ...base, status: "not_run" });
    }
  }

  const reviewRecords = usable.filter((record) => {
    return record.classification === "REVIEWER_FINDING" && record.criterionId === undefined;
  });
  const independentReviews = reviewRecords.filter(isIndependentReview);
  if (independentReviews.length < reviewRecords.length) {
    limitations.push("Reviewer evidence from a command source or an unapproved reviewer was not treated as independent");
  }
  const negativeReviews = independentReviews.filter((record) => record.result === "FAILED" || record.result === "BLOCKED");
  const cleanReviews = independentReviews.filter((record) => record.result === "PASSED");
  const findings: ShipClubEvidence["review"]["findings"] = negativeReviews.map((record) => {
    const severityValue = record.environment.reviewSeverity ?? record.environment.severity;
    const severity = severityValue === "blocker" || severityValue === "minor" || severityValue === "nit"
      ? severityValue
      : "major";
    const location = record.environment.location;
    return {
      severity,
      summary: summary(record),
      ...(location === undefined ? {} : { location }),
    };
  });
  const review: ShipClubEvidence["review"] = negativeReviews.length > 0
    ? { status: "changes_requested", findings }
    : cleanReviews.length > 0
      ? { status: "clean", findings: [] }
      : { status: "not_run", findings: [] };

  const endgameReady = criteria.every((criterion) => criterion.status === "verified")
    && criteria.every((criterion) => criterion.evidence.some((item) => item.type === "command"))
    && checks.length > 0
    && checks.every((check) => check.status === "passed")
    && review.status === "clean";
  const output: ShipClubEvidence = {
    schema_version: "1.0",
    spec_id: specification.id,
    status: blockers.length > 0 ? "blocked" : endgameReady ? "verified" : "in_progress",
    criteria,
    checks,
    review,
    ...(limitations.length > 0 ? { limitations: unique(limitations) } : {}),
    ...(blockers.length > 0 ? { blockers: unique(blockers) } : {}),
  };
  return validateEvidence(output, specification);
}

export function evaluateEndgame(
  specification: Specification,
  records: readonly Evidence[],
  options: EvidenceBuildOptions = {},
): ShipClubEvidence {
  return buildShipClubEvidence(specification, records, options);
}

export function isEndgameSatisfied(
  specification: Specification,
  records: readonly Evidence[],
  options: EvidenceBuildOptions = {},
): boolean {
  return evaluateEndgame(specification, records, options).status === "verified";
}
