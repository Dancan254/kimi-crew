import {
  CONTRACT_VERSION,
  type Approval,
  type Evidence,
  type PullRequestReference,
  type Task,
} from "./contracts.js";
import { verifyEvidenceIntegrity } from "./evidence.js";
import { ConflictError, PolicyError, ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";
import { validateEvidence, validateSpecification } from "./ship-club.js";
import {
  assertRepositoryAllowed,
  redactSecrets,
  type RepositoryPolicy,
} from "./security.js";

export interface PullRequestAction {
  taskId: string;
  repository: string;
  baseBranch: string;
  headBranch: string;
  headSha: string;
}

export interface DeliveryLinks {
  specification?: string;
  evidence?: Readonly<Record<string, string>>;
  review?: string;
  limitations?: string;
}

export interface DeliverPullRequestRequest extends PullRequestAction {
  title?: string;
  summary?: string;
  links?: DeliveryLinks;
}

export interface VerifiedDeliveryState {
  task: Task;
  evidence: readonly Evidence[];
  approvals: readonly Approval[];
}

export interface DeliveryStateProvider {
  loadCurrent(taskId: string): Promise<VerifiedDeliveryState>;
}

export interface FindPullRequestRequest {
  repository: string;
  baseBranch: string;
  headBranch: string;
}

export interface CreatePullRequestRequest extends FindPullRequestRequest {
  headSha: string;
  title: string;
  body: string;
}

export interface GitHubGateway {
  findPullRequest(request: FindPullRequestRequest): Promise<PullRequestReference | null>;
  createPullRequest(request: CreatePullRequestRequest): Promise<PullRequestReference>;
}

export interface GitPushRequest {
  repository: string;
  branch: string;
  sha: string;
}

export interface GitTransport {
  push(request: GitPushRequest): Promise<void>;
}

export interface DeliveryServiceOptions {
  github: GitHubGateway;
  git: GitTransport;
  state: DeliveryStateProvider;
  policy?: RepositoryPolicy | readonly string[];
  configuredSecrets?: readonly string[];
}

export function pullRequestActionDigest(action: PullRequestAction): string {
  return stableHash({
    action: "PULL_REQUEST",
    taskId: action.taskId,
    repository: action.repository,
    baseBranch: action.baseBranch,
    headBranch: action.headBranch,
    headSha: action.headSha,
  });
}

function validateSha(sha: string): void {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu.test(sha)) {
    throw new ValidationError("A pull request must be bound to a full Git commit SHA");
  }
}

function validateBranch(branch: string): void {
  if (
    branch.length === 0 ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.endsWith(".") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.toUpperCase() === "HEAD" ||
    branch.startsWith("refs/") ||
    /[\s~^:?*[\\\x00-\x20\x7f]/u.test(branch) ||
    branch.split("/").some((segment) => segment.length === 0 || segment.startsWith(".") || segment.endsWith(".lock"))
  ) {
    throw new ValidationError(`Invalid Git branch: ${branch}`);
  }
}

function assertMatchingPullRequest(
  reference: PullRequestReference,
  action: PullRequestAction,
): PullRequestReference {
  if (
    reference.headSha !== action.headSha ||
    reference.baseBranch !== action.baseBranch ||
    reference.headBranch !== action.headBranch ||
    !Number.isSafeInteger(reference.number) ||
    reference.number <= 0 ||
    reference.url.length === 0
  ) {
    throw new ConflictError("GitHub returned a pull request that does not match the approved action");
  }
  return reference;
}

function escapeMarkdownLabel(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function markdownLink(label: string, target: string): string {
  const safeTarget = target.replaceAll(" ", "%20").replaceAll(")", "%29").replaceAll("\n", "");
  return `[${escapeMarkdownLabel(label)}](${safeTarget})`;
}

function buildPullRequestBody(
  task: Task,
  evidence: readonly Evidence[],
  reviewEvidence: readonly Evidence[],
  request: DeliverPullRequestRequest,
): string {
  const specification = task.specification;
  if (specification === undefined) {
    throw new PolicyError("A verified specification is required before pull request delivery");
  }

  const links = request.links;
  const specificationLink = markdownLink(
    specification.id,
    links?.specification ?? `#specification-${encodeURIComponent(specification.id)}`,
  );
  const lines = [
    "## Specification",
    "",
    `${specificationLink}: ${specification.title}`,
    "",
    specification.outcome,
    "",
  ];
  if (request.summary !== undefined && request.summary.length > 0) {
    lines.push(request.summary, "");
  }

  lines.push("## Evidence", "");
  for (const item of evidence) {
    const target = links?.evidence?.[item.id] ?? item.artifactReference ?? `#evidence-${encodeURIComponent(item.id)}`;
    lines.push(`- ${markdownLink(item.id, target)} — ${item.classification} / ${item.result}: ${item.summary}`);
  }

  lines.push("", "## Review", "");
  for (const item of reviewEvidence) {
    const target = links?.review ?? item.artifactReference ?? `#review-${encodeURIComponent(item.id)}`;
    lines.push(`- ${markdownLink(item.id, target)} — ${item.result}: ${item.summary}`);
  }

  const limitations = [...new Set([
    ...task.limitations,
    ...evidence.flatMap((item) => item.limitations),
  ])];
  lines.push("", "## Limitations", "");
  if (limitations.length === 0) {
    lines.push(`- ${markdownLink("No known limitations", links?.limitations ?? "#limitations")}.`);
  } else {
    for (const limitation of limitations) {
      lines.push(`- ${markdownLink("Known limitation", links?.limitations ?? "#limitations")}: ${limitation}`);
    }
  }

  return lines.join("\n");
}

function isBaselineEvidence(item: Evidence): boolean {
  return item.classification === "OBSERVED_COMMAND" &&
    (item.source === "baseline" || item.environment.phase === "baseline");
}

function observedCommandPassed(item: Evidence): boolean {
  return item.classification === "OBSERVED_COMMAND" &&
    item.result === "PASSED" &&
    item.command !== undefined &&
    !item.command.timedOut &&
    item.command.exitCode === 0;
}

export function verifyReviewedCandidate(
  task: Task,
  evidence: readonly Evidence[],
  expectedHeadSha: string,
): Evidence[] {
  if (task.specification === undefined || task.endgameEvidence === undefined || task.candidate === undefined) {
    throw new PolicyError("A current candidate, specification, and verified endgame evidence are required");
  }
  try {
    const specification = validateSpecification(task.specification);
    validateEvidence(task.endgameEvidence, specification);
  } catch {
    throw new PolicyError("Endgame evidence does not match the current specification");
  }
  if (
    task.endgameEvidence.status !== "verified" ||
    task.endgameEvidence.review.status !== "clean" ||
    (task.endgameEvidence.blockers?.length ?? 0) > 0 ||
    task.candidate.headSha !== expectedHeadSha
  ) {
    throw new PolicyError("The candidate does not have verified endgame evidence and a clean review");
  }
  if (task.evidenceIds.length === 0 || evidence.length !== task.evidenceIds.length) {
    throw new PolicyError("Current task evidence is incomplete");
  }

  const expectedIds = new Set(task.evidenceIds);
  const actualIds = new Set<string>();
  const commandSources = new Set<string>();
  for (const item of evidence) {
    if (
      item.schemaVersion !== CONTRACT_VERSION ||
      item.taskId !== task.id ||
      !expectedIds.has(item.id) ||
      actualIds.has(item.id) ||
      item.redactionStatus === "QUARANTINED" ||
      !verifyEvidenceIntegrity(item)
    ) {
      throw new PolicyError("Task evidence is stale, incomplete, or has invalid integrity");
    }
    actualIds.add(item.id);

    if (item.classification === "OBSERVED_COMMAND") {
      if (isBaselineEvidence(item)) {
        continue;
      }
      commandSources.add(item.source);
      if (item.environment.candidateSha !== expectedHeadSha) {
        throw new PolicyError("Observed candidate evidence is not bound to the approved commit SHA");
      }
      if (
        item.result === "FAILED" ||
        item.result === "BLOCKED" ||
        (item.command !== undefined && (item.command.timedOut || item.command.exitCode !== 0))
      ) {
        throw new PolicyError("Candidate verification contains a failed or blocked check");
      }
    } else if (item.classification === "REVIEWER_FINDING") {
      if (item.environment.candidateSha !== expectedHeadSha) {
        throw new PolicyError("Review evidence is not bound to the approved commit SHA");
      }
      if (item.result !== "PASSED") {
        throw new PolicyError("Independent review is not clean");
      }
    }
  }
  if (actualIds.size !== expectedIds.size) {
    throw new PolicyError("Current task evidence is incomplete");
  }

  for (const criterion of task.specification.acceptance_criteria) {
    const covered = evidence.some((item) =>
      item.criterionId === criterion.id &&
      !isBaselineEvidence(item) &&
      item.environment.candidateSha === expectedHeadSha &&
      observedCommandPassed(item)
    );
    if (!covered) {
      throw new PolicyError(`Acceptance criterion ${criterion.id} lacks observed passing candidate coverage`);
    }
  }

  const review = evidence.filter((item) =>
    item.classification === "REVIEWER_FINDING" &&
    item.criterionId === undefined &&
    item.result === "PASSED" &&
    item.environment.candidateSha === expectedHeadSha &&
    item.source.startsWith("reviewer:") &&
    !commandSources.has(item.source)
  );
  if (review.length === 0) {
    throw new PolicyError("Independent clean review evidence is required");
  }
  return review;
}

function verifyApproval(task: Task, approvals: readonly Approval[], action: PullRequestAction): void {
  const digest = pullRequestActionDigest(action);
  const currentApprovalIds = new Set(task.approvalIds);
  const approved = approvals.some((approval) =>
    approval.schemaVersion === CONTRACT_VERSION &&
    approval.taskId === task.id &&
    currentApprovalIds.has(approval.id) &&
    approval.kind === "PULL_REQUEST" &&
    approval.status === "APPROVED" &&
    approval.actionDigest === digest &&
    approval.context.taskId === action.taskId &&
    approval.context.repository === action.repository &&
    approval.context.baseBranch === action.baseBranch &&
    approval.context.headBranch === action.headBranch &&
    approval.context.headSha === action.headSha
  );
  if (!approved) {
    throw new PolicyError("An approved pull request approval for the exact current action is required");
  }
}

export class DeliveryService {
  private readonly github: GitHubGateway;
  private readonly git: GitTransport;
  private readonly state: DeliveryStateProvider;
  private readonly policy: RepositoryPolicy | readonly string[];
  private readonly configuredSecrets: readonly string[];

  constructor(options: DeliveryServiceOptions) {
    this.github = options.github;
    this.git = options.git;
    this.state = options.state;
    this.policy = options.policy ?? [];
    this.configuredSecrets = options.configuredSecrets ?? [];
  }

  async deliver(request: DeliverPullRequestRequest): Promise<PullRequestReference> {
    assertRepositoryAllowed(request.repository, this.policy);
    validateSha(request.headSha);
    validateBranch(request.baseBranch);
    validateBranch(request.headBranch);

    const current = await this.state.loadCurrent(request.taskId);
    const task = current.task;
    if (
      task.schemaVersion !== CONTRACT_VERSION ||
      task.id !== request.taskId ||
      !Number.isSafeInteger(task.version) ||
      task.version <= 0 ||
      task.state !== "AWAITING_HUMAN"
    ) {
      throw new PolicyError("Delivery requires the verified current task in AWAITING_HUMAN state");
    }
    if (
      task.repository.id !== request.repository ||
      task.repository.defaultBranch !== request.baseBranch
    ) {
      throw new PolicyError("Delivery repository and base branch must match the current task scope");
    }
    if (request.headBranch === request.baseBranch || request.headBranch === task.repository.defaultBranch) {
      throw new PolicyError("Direct pushes to the default branch are not allowed");
    }

    if (task.candidate?.branch !== request.headBranch) {
      throw new PolicyError("Delivery branch must match the reviewed candidate branch");
    }
    const review = verifyReviewedCandidate(task, current.evidence, request.headSha);
    verifyApproval(task, current.approvals, request);
    if (task.blockers.length > 0) {
      throw new PolicyError("Task blockers must be resolved before pull request delivery");
    }
    const body = redactSecrets(
      buildPullRequestBody(task, current.evidence, review, request),
      this.configuredSecrets,
    );
    const title = redactSecrets(
      request.title ?? task.specification?.title ?? task.objective,
      this.configuredSecrets,
    );

    const lookup = {
      repository: request.repository,
      baseBranch: request.baseBranch,
      headBranch: request.headBranch,
    };
    const existing = await this.github.findPullRequest(lookup);
    if (existing !== null) {
      return assertMatchingPullRequest(existing, request);
    }

    await this.git.push({
      repository: request.repository,
      branch: request.headBranch,
      sha: request.headSha,
    });

    let created: PullRequestReference;
    try {
      created = await this.github.createPullRequest({
        ...lookup,
        headSha: request.headSha,
        title,
        body,
      });
    } catch (creationError) {
      let reconciled: PullRequestReference | null;
      try {
        reconciled = await this.github.findPullRequest(lookup);
      } catch {
        throw creationError;
      }
      if (reconciled === null) {
        throw creationError;
      }
      return assertMatchingPullRequest(reconciled, request);
    }

    return assertMatchingPullRequest(created, request);
  }
}
