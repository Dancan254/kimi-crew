export const CONTRACT_VERSION = 1 as const;

export const TASK_STATES = [
  "INTAKE",
  "SPECIFYING",
  "AWAITING_SPEC_APPROVAL",
  "READY",
  "BASELINING",
  "RUNNING",
  "VERIFYING",
  "INDEPENDENT_REVIEW",
  "AWAITING_HUMAN",
  "BLOCKED",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;

export type TaskState = (typeof TASK_STATES)[number];
export type TerminalTaskState = "COMPLETED" | "FAILED" | "CANCELLED";

export interface TaskOrigin {
  interface: "telegram" | "command_center" | "voice" | "github" | "cli";
  actor: string;
  externalId?: string;
}

export interface RepositoryScope {
  id: string;
  root: string;
  defaultBranch: string;
  writablePaths: string[];
}

export interface Task {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  correlationId: string;
  intakeKey: string;
  intakeHash: string;
  origin: TaskOrigin;
  repository: RepositoryScope;
  objective: string;
  state: TaskState;
  resumeState?: Exclude<TaskState, "AWAITING_HUMAN" | "BLOCKED" | TerminalTaskState>;
  version: number;
  specification?: Specification;
  executionPlan?: ExecutionPlan;
  approvedSpecificationHash?: string;
  workerIds: string[];
  evidenceIds: string[];
  steeringIds: string[];
  approvalIds: string[];
  pullRequest?: PullRequestReference;
  candidate?: CandidateReference;
  endgameEvidence?: ShipClubEvidence;
  currentAttempt?: number;
  activeAssignmentId?: string;
  blockers: string[];
  limitations: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CandidateReference {
  baseSha: string;
  headSha: string;
  branch: string;
  worktreePath: string;
  fingerprint: string;
  patchHash: string;
  changedFiles: string[];
  attempt: number;
}

export interface TaskTransition {
  id: string;
  taskId: string;
  sequence: number;
  fromState: TaskState | null;
  toState: TaskState;
  fromVersion: number | null;
  toVersion: number;
  actor: string;
  reason: string;
  evidenceReference?: string;
  at: string;
}

export interface AcceptanceCriterion {
  id: `AC-${number}`;
  statement: string;
  verification: string[];
}

export interface Specification {
  schema_version: "1.0";
  id: string;
  title: string;
  problem: string;
  outcome: string;
  acceptance_criteria: AcceptanceCriterion[];
  non_goals?: string[];
  constraints?: string[];
  risk?: {
    level: "low" | "medium" | "high";
    areas?: string[];
    rollout?: string;
    rollback?: string;
  };
  skill_preferences?: {
    prefer?: string[];
    avoid?: string[];
  };
}

export interface PlannedAcceptanceCheck {
  criterionId: AcceptanceCriterion["id"];
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecutionPlan {
  schemaVersion: typeof CONTRACT_VERSION;
  kind: "bug" | "feature";
  acceptanceChecks: PlannedAcceptanceCheck[];
  commitMessage: string;
  plannedAt: string;
  planner: string;
}

export interface ExecutionPlanDraft {
  kind: "bug" | "feature";
  acceptanceChecks: PlannedAcceptanceCheck[];
  commitMessage: string;
}

export interface WorkerAssignment {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  attempt: number;
  role: "specifier" | "reproduction" | "implementation" | "review" | "verification";
  objective: string;
  inputContext: string[];
  excludedContext: string[];
  writableScope: string[];
  requiredSkills: string[];
  allowedTools: string[];
  approvalPolicy: string;
  budget: Budget;
  timeoutMs: number;
  worktreePath?: string;
  branch?: string;
  sessionId?: string;
  status: "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
}

export interface Budget {
  maxWorkers: number;
  maxRuntimeMs: number;
  maxRetries: number;
  maxModelTokens?: number;
}

export interface CommandResult {
  argv: string[];
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  startedAt: string;
  durationMs: number;
  timedOut: boolean;
}

export interface WorkerResult {
  schemaVersion: typeof CONTRACT_VERSION;
  assignmentId: string;
  taskId: string;
  attempt: number;
  outcome: "COMPLETED" | "BLOCKED" | "FAILED";
  claims: string[];
  observations: string[];
  changedFiles: string[];
  verification: CommandResult[];
  blockers: string[];
  limitations: string[];
  summary: string;
}

export type WorkerActivityKind = "REGISTERED" | "SESSION" | "MODEL" | "TOOL" | "VERIFICATION" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface WorkerActivityUpdate {
  kind: WorkerActivityKind;
  summary: string;
  detail?: string;
  at?: string;
}

export interface WorkerActivity extends WorkerActivityUpdate {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  assignmentId: string;
  attempt: number;
  role: WorkerAssignment["role"];
  at: string;
}

export interface WorkerSnapshot {
  assignment: WorkerAssignment;
  result?: WorkerResult;
  registeredAt: string;
  updatedAt: string;
  completedAt?: string;
  activities: WorkerActivity[];
}

export interface Evidence {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  criterionId?: string;
  classification: "AGENT_CLAIM" | "OBSERVED_COMMAND" | "REVIEWER_FINDING" | "HUMAN_DECISION";
  source: string;
  timestamp: string;
  environment: Record<string, string>;
  artifactReference?: string;
  integrity?: string;
  result: "PASSED" | "FAILED" | "BLOCKED" | "INFORMATIONAL";
  limitations: string[];
  redactionStatus: "NOT_REQUIRED" | "REDACTED" | "QUARANTINED";
  command?: CommandResult;
  summary: string;
}

export interface ShipClubEvidence {
  schema_version: "1.0";
  spec_id: string;
  status: "in_progress" | "blocked" | "verified";
  criteria: Array<{
    id: string;
    status: "unverified" | "failed" | "verified";
    evidence: Array<{
      type: "test" | "command" | "end_to_end" | "review" | "manual";
      summary: string;
      reference?: string;
    }>;
  }>;
  checks: Array<{
    command: string;
    status: "not_run" | "failed" | "passed";
    exit_code?: number;
    summary?: string;
  }>;
  review: {
    status: "not_run" | "clean" | "changes_requested";
    findings: Array<{
      severity: "blocker" | "major" | "minor" | "nit";
      summary: string;
      location?: string;
    }>;
  };
  baseline?: ShipClubEvidence["checks"];
  limitations?: string[];
  blockers?: string[];
}

export type SteeringIntent = "steer" | "cancel" | "queue" | "status";

export interface SteeringEvent {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  sequence: number;
  clientKey: string;
  intent: SteeringIntent;
  instruction: string;
  actor: string;
  status: "RECEIVED" | "SUBMITTED" | "ACCEPTED" | "OBSERVED" | "DEFERRED" | "SKIPPED" | "FAILED";
  receivedAt: string;
  submittedAt?: string;
  acceptedAt?: string;
  observedAt?: string;
  detail?: string;
}

export interface Approval {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  kind: "SPECIFICATION" | "COMMIT" | "PULL_REQUEST" | "LEARNING" | "POLICY" | "MERGE" | "DEPLOYMENT";
  actionDigest: string;
  context: Record<string, unknown>;
  status: "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED" | "CANCELLED";
  requestedBy: string;
  requestedAt: string;
  decidedBy?: string;
  decidedAt?: string;
}

export interface PullRequestReference {
  number: number;
  url: string;
  headSha: string;
  baseBranch: string;
  headBranch: string;
}

export interface Routine {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  revision: number;
  name: string;
  trigger: {
    type: "manual" | "github_issue" | "github_check" | "github_review";
    repository?: string;
    actions?: string[];
  };
  eligibility: string[];
  workflow: string;
  state: "ACTIVE" | "PAUSED";
  budget: Budget;
  failureBehavior: "BLOCK" | "FAIL";
  approvalRequirements: string[];
  createdAt: string;
  updatedAt: string;
}

export interface LearningProposal {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  revision: number;
  taskId: string;
  correctionIds: string[];
  failureClass: string;
  preventionLevel: "ARCHITECTURE" | "TYPE" | "SCHEMA" | "STATIC_CHECK" | "TEST" | "RUNTIME_ASSERTION" | "SKILL" | "DOCUMENTATION";
  affectedFiles: string[];
  rationale: string;
  verification: string[];
  rollback: string;
  status: "PENDING" | "APPROVED" | "REJECTED";
  createdAt: string;
  decision?: {
    actor: string;
    at: string;
    note?: string;
  };
}

export interface Correction {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  taskId: string;
  evidenceReferences: string[];
  failureClass: string;
  instruction: string;
  actor: string;
  createdAt: string;
}

export interface CompletionReport {
  built: string[];
  verified: string[];
  blocked: string[];
  limitations: string[];
  evidence: string[];
  pullRequest?: PullRequestReference;
}
