import type { Approval, Evidence, Task } from "./contracts.js";
import type { CommitPersistence, CommitPersistenceInput } from "./commit.js";
import type { DeliveryStateProvider, VerifiedDeliveryState } from "./delivery.js";
import { ConflictError, ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";

export interface CoordinatorDeliveryStore {
  getTask(taskId: string): Task | undefined;
  listEvidence(taskId: string): Evidence[];
  listApprovals(taskId: string): Approval[];
}

export interface CoordinatorDeliverySource {
  store: CoordinatorDeliveryStore;
}

export class CoordinatorDeliveryState implements DeliveryStateProvider {
  private readonly store: CoordinatorDeliveryStore;

  constructor(source: CoordinatorDeliveryStore | CoordinatorDeliverySource) {
    this.store = "store" in source ? source.store : source;
  }

  async loadCurrent(taskId: string): Promise<VerifiedDeliveryState> {
    const task = this.store.getTask(taskId);
    if (task === undefined) {
      throw new ValidationError(`Unknown task ${taskId}`);
    }
    const currentEvidenceIds = new Set(task.evidenceIds);
    return {
      task,
      evidence: this.store.listEvidence(taskId).filter((item) => currentEvidenceIds.has(item.id)),
      approvals: this.store.listApprovals(taskId),
    };
  }
}

export interface CoordinatorMutationAudit {
  action: string;
  actor: string;
  reason: string;
  evidenceReference?: string;
  at?: string;
  details?: unknown;
}

export interface CoordinatorCommitStore extends CoordinatorDeliveryStore {
  saveEvidence(evidence: Evidence, audit?: CoordinatorMutationAudit): Evidence;
  updateTask(task: Task, expectedVersion: number, audit: CoordinatorMutationAudit): Task;
}

export interface CoordinatorCommitSource {
  store: CoordinatorCommitStore;
}

export class CoordinatorCommitPersistence implements CommitPersistence {
  private readonly store: CoordinatorCommitStore;

  constructor(source: CoordinatorCommitStore | CoordinatorCommitSource) {
    this.store = "store" in source ? source.store : source;
  }

  async persistVerifiedCommit(input: CommitPersistenceInput): Promise<Task> {
    const candidate = input.task.candidate;
    const endgameEvidence = input.task.endgameEvidence;
    if (candidate === undefined || endgameEvidence === undefined) {
      throw new ValidationError("Refreshed commit persistence requires a candidate and endgame evidence");
    }
    const initial = this.requireTask(input.task.id);
    if (this.isRefreshed(initial, input)) {
      return initial;
    }
    this.assertPreviousCandidate(initial, input);

    for (const item of input.evidence) {
      this.store.saveEvidence(item, {
        action: "commit.evidence.refreshed",
        actor: input.actor,
        reason: input.message,
        evidenceReference: item.id,
        at: item.timestamp,
      });
    }

    const current = this.requireTask(input.task.id);
    if (this.isRefreshed(current, input)) {
      return current;
    }
    this.assertPreviousCandidate(current, input);
    const next: Task = {
      ...current,
      candidate,
      endgameEvidence,
      evidenceIds: [...input.task.evidenceIds],
    };
    return this.store.updateTask(next, current.version, {
      action: "commit.candidate.verified",
      actor: input.actor,
      reason: input.message,
      details: {
        previousHeadSha: input.previousTask.candidate?.headSha,
        headSha: input.task.candidate?.headSha,
        patchHash: input.task.candidate?.patchHash,
        evidenceIds: next.evidenceIds,
      },
    });
  }

  private requireTask(taskId: string): Task {
    const task = this.store.getTask(taskId);
    if (task === undefined) {
      throw new ValidationError(`Unknown task ${taskId}`);
    }
    return task;
  }

  private assertPreviousCandidate(current: Task, input: CommitPersistenceInput): void {
    if (
      current.state !== "AWAITING_HUMAN" ||
      stableHash(current.candidate) !== stableHash(input.previousTask.candidate)
    ) {
      throw new ConflictError("Task candidate changed before refreshed commit evidence could be persisted");
    }
  }

  private isRefreshed(current: Task, input: CommitPersistenceInput): boolean {
    return current.state === "AWAITING_HUMAN" &&
      stableHash(current.candidate) === stableHash(input.task.candidate) &&
      stableHash(current.endgameEvidence) === stableHash(input.task.endgameEvidence) &&
      stableHash(current.evidenceIds) === stableHash(input.task.evidenceIds);
  }
}
