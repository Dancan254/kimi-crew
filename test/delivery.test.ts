import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { CoordinatorCommitPersistence, CoordinatorDeliveryState } from "../src/coordinator-delivery.js";
import type { CommitPersistenceInput } from "../src/commit.js";
import {
  CONTRACT_VERSION,
  type Approval,
  type CommandResult,
  type Evidence,
  type PullRequestReference,
  type ShipClubEvidence,
  type Task,
} from "../src/contracts.js";
import {
  DeliveryService,
  pullRequestActionDigest,
  type CreatePullRequestRequest,
  type DeliverPullRequestRequest,
  type FindPullRequestRequest,
  type GitHubGateway,
  type GitPushRequest,
  type GitTransport,
  type VerifiedDeliveryState,
} from "../src/delivery.js";
import { PolicyError } from "../src/errors.js";
import { withEvidenceIntegrity } from "../src/evidence.js";
import { stableHash } from "../src/ids.js";

const BASE_SHA = "0".repeat(40);
const HEAD_SHA = "a".repeat(40);
const OTHER_SHA = "b".repeat(40);
const REPOSITORY = "octo/project";

function command(exitCode = 0): CommandResult {
  return {
    argv: ["npm", "test"],
    cwd: "/work/candidate",
    exitCode,
    stdout: exitCode === 0 ? "passed" : "failed",
    stderr: "",
    startedAt: "2026-01-01T00:30:00.000Z",
    durationMs: 10,
    timedOut: false,
  };
}

function makeEndgame(): ShipClubEvidence {
  return {
    schema_version: "1.0",
    spec_id: "SPEC-1",
    status: "verified",
    criteria: [{
      id: "AC-1",
      status: "verified",
      evidence: [{ type: "command", summary: "Tests passed", reference: "evidence_test" }],
    }],
    checks: [{ command: "npm test", status: "passed", exit_code: 0 }],
    review: { status: "clean", findings: [] },
  };
}

function makeTask(): Task {
  const specification: NonNullable<Task["specification"]> = {
    schema_version: "1.0",
    id: "SPEC-1",
    title: "Explicit delivery",
    problem: "Delivery needs human authorization",
    outcome: "Only the approved change becomes a pull request",
    acceptance_criteria: [{
      id: "AC-1",
      statement: "Verified behavior is delivered",
      verification: ["npm test"],
    }],
  };
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "task_1",
    correlationId: "correlation_1",
    intakeKey: "intake_1",
    intakeHash: "hash_1",
    origin: { interface: "cli", actor: "tester" },
    repository: {
      id: REPOSITORY,
      root: "/work/project",
      defaultBranch: "main",
      writablePaths: ["src/"],
    },
    objective: "Ship the verified change",
    state: "AWAITING_HUMAN",
    version: 7,
    specification,
    approvedSpecificationHash: stableHash(specification),
    candidate: {
      baseSha: BASE_SHA,
      headSha: HEAD_SHA,
      branch: "feature/explicit-delivery",
      worktreePath: "/work/candidate",
      fingerprint: "candidate-fingerprint",
      patchHash: "candidate-patch",
      changedFiles: ["src/index.ts"],
      attempt: 1,
    },
    endgameEvidence: makeEndgame(),
    workerIds: [],
    evidenceIds: ["evidence_test", "evidence_review"],
    steeringIds: [],
    approvalIds: ["approval_pr"],
    blockers: [],
    limitations: ["Manual mobile preview remains"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T01:00:00.000Z",
  };
}

function makeEvidence(): Evidence[] {
  return [
    withEvidenceIntegrity({
      schemaVersion: CONTRACT_VERSION,
      id: "evidence_test",
      taskId: "task_1",
      criterionId: "AC-1",
      classification: "OBSERVED_COMMAND",
      source: "orchestrator",
      timestamp: "2026-01-01T00:30:00.000Z",
      environment: { candidateSha: HEAD_SHA, phase: "candidate" },
      artifactReference: "https://ci.example.test/run/1",
      result: "PASSED",
      limitations: [],
      redactionStatus: "NOT_REQUIRED",
      command: command(),
      summary: "All tests passed",
    }),
    withEvidenceIntegrity({
      schemaVersion: CONTRACT_VERSION,
      id: "evidence_review",
      taskId: "task_1",
      classification: "REVIEWER_FINDING",
      source: "reviewer:independent",
      timestamp: "2026-01-01T00:45:00.000Z",
      environment: { candidateSha: HEAD_SHA, phase: "candidate", candidateInspection: "clean" },
      artifactReference: "https://reviews.example.test/review/1",
      result: "PASSED",
      limitations: [],
      redactionStatus: "NOT_REQUIRED",
      summary: "No blocking findings",
    }),
  ];
}

function makeRequest(overrides: Partial<DeliverPullRequestRequest> = {}): DeliverPullRequestRequest {
  return {
    taskId: "task_1",
    repository: REPOSITORY,
    baseBranch: "main",
    headBranch: "feature/explicit-delivery",
    headSha: HEAD_SHA,
    links: {
      specification: "https://specs.example.test/SPEC-1",
      evidence: { evidence_test: "https://ci.example.test/run/1" },
      review: "https://reviews.example.test/review/1",
      limitations: "https://evidence.example.test/limitations",
    },
    ...overrides,
  };
}

function makeApproval(request: DeliverPullRequestRequest, overrides: Partial<Approval> = {}): Approval {
  return {
    schemaVersion: CONTRACT_VERSION,
    id: "approval_pr",
    taskId: request.taskId,
    kind: "PULL_REQUEST",
    actionDigest: pullRequestActionDigest(request),
    context: {
      taskId: request.taskId,
      repository: request.repository,
      baseBranch: request.baseBranch,
      headBranch: request.headBranch,
      headSha: request.headSha,
    },
    status: "APPROVED",
    requestedBy: "worker",
    requestedAt: "2026-01-01T00:50:00.000Z",
    decidedBy: "human",
    decidedAt: "2026-01-01T00:55:00.000Z",
    ...overrides,
  };
}

class FakeGitHub implements GitHubGateway {
  existing: PullRequestReference | null = null;
  created: CreatePullRequestRequest | undefined;
  findCalls = 0;
  createCalls = 0;
  failCreate = false;
  createBeforeFailure = false;

  async findPullRequest(_request: FindPullRequestRequest): Promise<PullRequestReference | null> {
    this.findCalls += 1;
    return this.existing;
  }

  async createPullRequest(request: CreatePullRequestRequest): Promise<PullRequestReference> {
    this.createCalls += 1;
    this.created = request;
    if (this.createBeforeFailure || !this.failCreate) {
      this.existing = {
        number: 42,
        url: "https://github.test/octo/project/pull/42",
        headSha: request.headSha,
        baseBranch: request.baseBranch,
        headBranch: request.headBranch,
      };
    }
    if (this.failCreate) {
      throw new Error("connection reset after request");
    }
    if (this.existing === null) {
      throw new Error("fake did not create a pull request");
    }
    return this.existing;
  }
}

class FakeGitTransport implements GitTransport {
  readonly pushes: GitPushRequest[] = [];

  async push(request: GitPushRequest): Promise<void> {
    this.pushes.push(request);
  }
}

function makeState(overrides: Partial<VerifiedDeliveryState> = {}): VerifiedDeliveryState {
  const request = makeRequest();
  return {
    task: makeTask(),
    evidence: makeEvidence(),
    approvals: [makeApproval(request)],
    ...overrides,
  };
}

function makeService(state: VerifiedDeliveryState = makeState()) {
  const github = new FakeGitHub();
  const git = new FakeGitTransport();
  const service = new DeliveryService({
    github,
    git,
    state: { loadCurrent: async () => state },
    policy: [REPOSITORY],
  });
  return { service, github, git };
}

async function assertPolicyDenied(operation: Promise<unknown>): Promise<void> {
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(error instanceof PolicyError);
    assert.equal(error.code, "POLICY_DENIED");
    return true;
  });
}

describe("DeliveryService authorization", () => {
  it("delivers only with an approved exact pull request action", async () => {
    const { service, github, git } = makeService();
    const result = await service.deliver(makeRequest());

    assert.equal(result.number, 42);
    assert.deepEqual(git.pushes, [{
      repository: REPOSITORY,
      branch: "feature/explicit-delivery",
      sha: HEAD_SHA,
    }]);
    assert.equal(github.createCalls, 1);
    assert.equal(github.created?.headSha, HEAD_SHA);
    assert.match(github.created?.body ?? "", /## Specification/);
    assert.match(github.created?.body ?? "", /https:\/\/specs\.example\.test\/SPEC-1/);
    assert.match(github.created?.body ?? "", /## Evidence/);
    assert.match(github.created?.body ?? "", /https:\/\/ci\.example\.test\/run\/1/);
    assert.match(github.created?.body ?? "", /## Review/);
    assert.match(github.created?.body ?? "", /No blocking findings/);
    assert.match(github.created?.body ?? "", /## Limitations/);
    assert.match(github.created?.body ?? "", /Manual mobile preview remains/);
  });

  it("keeps approval valid across task version increments and status steering", async () => {
    const approval = makeApproval(makeRequest());
    approval.context.taskVersion = 6;
    const task = {
      ...makeTask(),
      version: 19,
      steeringIds: ["steering_status_1", "steering_status_2"],
    };
    const { service, git } = makeService(makeState({ task, approvals: [approval] }));

    const result = await service.deliver(makeRequest());
    assert.equal(result.number, 42);
    assert.equal(git.pushes.length, 1);
  });

  it("rejects missing, pending, stale-digest, and commit-only approvals", async () => {
    for (const approvals of [
      [],
      [makeApproval(makeRequest(), { status: "PENDING" })],
      [makeApproval(makeRequest(), { actionDigest: stableHash("stale approval") })],
      [makeApproval(makeRequest(), { kind: "COMMIT" })],
    ]) {
      const { service, github, git } = makeService(makeState({ approvals }));
      await assertPolicyDenied(service.deliver(makeRequest()));
      assert.equal(git.pushes.length, 0);
      assert.equal(github.createCalls, 0);
    }
  });

  it("rejects an approval for a different head SHA", async () => {
    const approvedRequest = makeRequest({ headSha: OTHER_SHA });
    const state = makeState({ approvals: [makeApproval(approvedRequest)] });
    const { service, git } = makeService(state);

    await assertPolicyDenied(service.deliver(makeRequest()));
    assert.equal(git.pushes.length, 0);
  });

  it("rejects an arbitrary approved SHA that is not the current candidate", async () => {
    const request = makeRequest({ headSha: OTHER_SHA });
    const state = makeState({ approvals: [makeApproval(request)] });
    const { service, git } = makeService(state);

    await assertPolicyDenied(service.deliver(request));
    assert.equal(git.pushes.length, 0);
  });

  it("rejects evidence bound to a different candidate SHA", async () => {
    const evidence = makeEvidence();
    const first = evidence[0]!;
    evidence[0] = withEvidenceIntegrity({
      ...first,
      environment: { ...first.environment, candidateSha: OTHER_SHA },
    });
    const { service, git } = makeService(makeState({ evidence }));

    await assertPolicyDenied(service.deliver(makeRequest()));
    assert.equal(git.pushes.length, 0);
  });

  it("rejects incomplete, tampered, or uncovered evidence", async () => {
    const missingReview = makeEvidence().slice(0, 1);
    const incompleteTask = { ...makeTask(), evidenceIds: ["evidence_test"] };
    const incomplete = makeService(makeState({ task: incompleteTask, evidence: missingReview }));
    await assertPolicyDenied(incomplete.service.deliver(makeRequest()));
    assert.equal(incomplete.git.pushes.length, 0);

    const tamperedEvidence = makeEvidence();
    tamperedEvidence[0] = { ...tamperedEvidence[0]!, summary: "tampered" };
    const tampered = makeService(makeState({ evidence: tamperedEvidence }));
    await assertPolicyDenied(tampered.service.deliver(makeRequest()));
    assert.equal(tampered.git.pushes.length, 0);

    const uncoveredEvidence = makeEvidence();
    const observed = { ...uncoveredEvidence[0]! };
    delete observed.criterionId;
    uncoveredEvidence[0] = withEvidenceIntegrity(observed);
    const uncovered = makeService(makeState({ evidence: uncoveredEvidence }));
    await assertPolicyDenied(uncovered.service.deliver(makeRequest()));
    assert.equal(uncovered.git.pushes.length, 0);
  });

  it("allows historical baseline failures but rejects candidate failures", async () => {
    const baseline = withEvidenceIntegrity({
      schemaVersion: CONTRACT_VERSION,
      id: "evidence_baseline",
      taskId: "task_1",
      criterionId: "AC-1",
      classification: "OBSERVED_COMMAND",
      source: "baseline",
      timestamp: "2026-01-01T00:20:00.000Z",
      environment: { candidateSha: BASE_SHA, phase: "baseline" },
      result: "FAILED",
      limitations: [],
      redactionStatus: "NOT_REQUIRED",
      command: command(1),
      summary: "Historical baseline reproduced the failure",
    });
    const task = { ...makeTask(), evidenceIds: [...makeTask().evidenceIds, baseline.id] };
    task.endgameEvidence = {
      ...makeEndgame(),
      baseline: [{ command: "npm test", status: "failed", exit_code: 1 }],
    };
    const allowed = makeService(makeState({ task, evidence: [...makeEvidence(), baseline] }));
    assert.equal((await allowed.service.deliver(makeRequest())).number, 42);

    const candidateFailure = withEvidenceIntegrity({
      ...baseline,
      source: "orchestrator",
      environment: { candidateSha: HEAD_SHA, phase: "candidate" },
    });
    const rejected = makeService(makeState({ task, evidence: [...makeEvidence(), candidateFailure] }));
    await assertPolicyDenied(rejected.service.deliver(makeRequest()));
    assert.equal(rejected.git.pushes.length, 0);
  });

  it("rejects a default branch push before using GitHub or Git", async () => {
    const request = makeRequest({ headBranch: "main" });
    const state = makeState({ approvals: [makeApproval(request)] });
    const { service, github, git } = makeService(state);

    await assertPolicyDenied(service.deliver(request));
    assert.equal(git.pushes.length, 0);
    assert.equal(github.findCalls, 0);
    assert.equal(github.createCalls, 0);
  });

  it("rejects missing specifications and unresolved blockers before pushing", async () => {
    const withoutSpecification = { ...makeTask() };
    delete withoutSpecification.specification;
    const missingSpecService = makeService(makeState({ task: withoutSpecification }));
    await assertPolicyDenied(missingSpecService.service.deliver(makeRequest()));
    assert.equal(missingSpecService.git.pushes.length, 0);

    const blocked = { ...makeTask(), blockers: ["Verification is incomplete"] };
    const blockedService = makeService(makeState({ task: blocked }));
    await assertPolicyDenied(blockedService.service.deliver(makeRequest()));
    assert.equal(blockedService.git.pushes.length, 0);
  });

  it("denies repositories that are not explicitly allowed", async () => {
    const github = new FakeGitHub();
    const git = new FakeGitTransport();
    const service = new DeliveryService({
      github,
      git,
      state: { loadCurrent: async () => makeState() },
    });
    await assertPolicyDenied(service.deliver(makeRequest()));
    assert.equal(git.pushes.length, 0);
  });
});

describe("DeliveryService reconciliation", () => {
  it("returns an existing exact pull request without another push or create", async () => {
    const { service, github, git } = makeService();
    github.existing = {
      number: 42,
      url: "https://github.test/octo/project/pull/42",
      headSha: HEAD_SHA,
      baseBranch: "main",
      headBranch: "feature/explicit-delivery",
    };

    const first = await service.deliver(makeRequest());
    const second = await service.deliver(makeRequest());
    assert.equal(first.number, 42);
    assert.deepEqual(second, first);
    assert.equal(github.findCalls, 2);
    assert.equal(github.createCalls, 0);
    assert.equal(git.pushes.length, 0);
  });

  it("reconciles a pull request created before an uncertain gateway failure", async () => {
    const { service, github, git } = makeService();
    github.failCreate = true;
    github.createBeforeFailure = true;

    const result = await service.deliver(makeRequest());
    assert.equal(result.number, 42);
    assert.equal(github.findCalls, 2);
    assert.equal(github.createCalls, 1);
    assert.equal(git.pushes.length, 1);
  });

  it("propagates creation failure when reconciliation finds no pull request", async () => {
    const { service, github } = makeService();
    github.failCreate = true;

    await assert.rejects(service.deliver(makeRequest()), /connection reset after request/);
    assert.equal(github.findCalls, 2);
    assert.equal(github.createCalls, 1);
  });

  it("redacts configured secrets from the pull request title and body", async () => {
    const evidence = makeEvidence();
    evidence[0] = withEvidenceIntegrity({
      ...evidence[0]!,
      summary: "Used configured-secret-123 during verification",
    });
    const state = makeState({ evidence });
    const github = new FakeGitHub();
    const service = new DeliveryService({
      github,
      git: new FakeGitTransport(),
      state: { loadCurrent: async () => state },
      policy: [REPOSITORY],
      configuredSecrets: ["configured-secret-123"],
    });

    await service.deliver(makeRequest({ title: "Release configured-secret-123" }));
    assert.equal(github.created?.title, "Release [REDACTED]");
    assert.doesNotMatch(github.created?.body ?? "", /configured-secret-123/);
    assert.match(github.created?.body ?? "", /\[REDACTED\]/);
  });
});

describe("CoordinatorDeliveryState", () => {
  it("loads current task, evidence, and approvals through public store reads", async () => {
    const state = makeState();
    const provider = new CoordinatorDeliveryState({
      store: {
        getTask: (taskId) => taskId === state.task.id ? state.task : undefined,
        listEvidence: () => [...state.evidence],
        listApprovals: () => [...state.approvals],
      },
    });
    assert.deepEqual(await provider.loadCurrent(state.task.id), state);
  });
});


describe("CoordinatorCommitPersistence", () => {
  it("saves refreshed evidence before the candidate update and recovers idempotently", async () => {
    const previousTask = makeTask();
    let current = structuredClone(previousTask);
    const records = new Map(makeEvidence().map((item) => [item.id, item]));
    const refreshedEvidence = makeEvidence().map((item, index) => withEvidenceIntegrity({
      ...item,
      id: `refreshed_${index}`,
      environment: { ...item.environment, candidateSha: OTHER_SHA },
    }));
    const refreshedTask: Task = {
      ...previousTask,
      candidate: { ...previousTask.candidate!, headSha: OTHER_SHA, fingerprint: "committed-fingerprint" },
      evidenceIds: refreshedEvidence.map((item) => item.id),
    };
    let saves = 0;
    const persistence = new CoordinatorCommitPersistence({
      getTask: () => current,
      listEvidence: () => [...records.values()],
      listApprovals: () => [],
      saveEvidence: (item) => {
        saves += 1;
        const existing = records.get(item.id);
        if (existing !== undefined) {
          assert.deepEqual(existing, item);
          return existing;
        }
        records.set(item.id, item);
        current = { ...current, version: current.version + 1, evidenceIds: [...current.evidenceIds, item.id] };
        return item;
      },
      updateTask: (task, expectedVersion) => {
        assert.equal(expectedVersion, current.version);
        current = { ...task, version: current.version + 1 };
        return current;
      },
    });
    const input: CommitPersistenceInput = {
      previousTask,
      task: refreshedTask,
      evidence: refreshedEvidence,
      actor: "human",
      message: "feat: exact commit",
    };

    const persisted = await persistence.persistVerifiedCommit(input);
    assert.equal(persisted.candidate?.headSha, OTHER_SHA);
    assert.deepEqual(persisted.evidenceIds, refreshedTask.evidenceIds);
    assert.equal(saves, 2);
    assert.equal(persisted.version, previousTask.version + 3);

    const recovered = await persistence.persistVerifiedCommit(input);
    assert.equal(recovered.version, persisted.version);
    assert.equal(saves, 2);
  });
});
