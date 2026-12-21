import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  CONTRACT_VERSION,
  type Correction,
  type LearningProposal,
} from "./contracts.js";
import { ConflictError, CrewError, PolicyError, ValidationError } from "./errors.js";
import { newId, now, stableHash } from "./ids.js";

export const PREVENTION_LEVEL_PRIORITY = [
  "TEST",
  "STATIC_CHECK",
  "SCHEMA",
  "TYPE",
  "ARCHITECTURE",
  "RUNTIME_ASSERTION",
  "SKILL",
  "DOCUMENTATION",
] as const satisfies readonly LearningProposal["preventionLevel"][];

export type CorrectionCapture = Omit<Correction, "schemaVersion" | "id" | "createdAt">;

export interface LearningProposalCandidate {
  preventionLevel: LearningProposal["preventionLevel"];
  rationale: string;
  affectedFiles: string[];
  verification: string[];
  rollback: string;
}

export interface GenerateLearningProposalInput {
  taskId: string;
  correctionIds: string[];
  failureClass: string;
  candidates: LearningProposalCandidate[];
}

export type LearningProposalUpdate = Partial<Omit<LearningProposalCandidate, "preventionLevel">> & {
  preventionLevel?: LearningProposal["preventionLevel"];
};

export interface HumanAuthenticationRequest {
  actor: string;
  credential: unknown;
  proposal: Readonly<LearningProposal>;
  decision: "APPROVED" | "REJECTED";
}

export type HumanAuthenticator = (request: HumanAuthenticationRequest) => boolean | Promise<boolean>;

export interface LearningDecisionInput {
  decision: "APPROVED" | "REJECTED";
  expectedRevision: number;
  actor: string;
  credential?: unknown;
  idempotencyKey: string;
  note?: string;
}

export interface LearningDecisionRecord {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  proposalId: string;
  proposalRevision: number;
  idempotencyKey: string;
  requestHash: string;
  decision: "APPROVED" | "REJECTED";
  actor: string;
  at: string;
  note?: string;
}

export interface LearningApplier {
  apply(proposal: Readonly<LearningProposal>): void | Promise<void>;
}

interface LearningState {
  corrections: Correction[];
  proposals: LearningProposal[];
  decisions: LearningDecisionRecord[];
}

export interface LearningStoreOptions {
  authenticateHuman: HumanAuthenticator;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function immutable<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) {
      immutable(child);
    }
    Object.freeze(value);
  }
  return value;
}

function requiredText(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  return value;
}

function requiredTextList(value: string[], field: string, allowEmpty = false): void {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
    throw new ValidationError(`${field} must contain at least one entry`);
  }
  for (const entry of value) {
    requiredText(entry, `${field} entry`);
  }
}

function validateCandidate(candidate: LearningProposalCandidate): void {
  if (!PREVENTION_LEVEL_PRIORITY.includes(candidate.preventionLevel)) {
    throw new ValidationError(`Unknown prevention level ${String(candidate.preventionLevel)}`);
  }
  requiredText(candidate.rationale, "rationale");
  requiredTextList(candidate.affectedFiles, "affectedFiles");
  requiredTextList(candidate.verification, "verification");
  requiredText(candidate.rollback, "rollback");
}

function decisionRequestHash(proposalId: string, input: LearningDecisionInput): string {
  return stableHash({
    proposalId,
    decision: input.decision,
    expectedRevision: input.expectedRevision,
    actor: input.actor,
    idempotencyKey: input.idempotencyKey,
    note: input.note ?? null,
  });
}

export class LearningStore {
  readonly filePath: string;
  private readonly authenticateHuman: HumanAuthenticator;
  private state: LearningState = { corrections: [], proposals: [], decisions: [] };
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string, options: LearningStoreOptions) {
    this.filePath = resolve(filePath);
    this.authenticateHuman = options.authenticateHuman;
  }

  async captureCorrection(capture: CorrectionCapture): Promise<Correction> {
    requiredText(capture.taskId, "taskId");
    requiredTextList(capture.evidenceReferences, "evidenceReferences");
    if (new Set(capture.evidenceReferences).size !== capture.evidenceReferences.length) {
      throw new ValidationError("evidenceReferences must be unique");
    }
    requiredText(capture.failureClass, "failureClass");
    requiredText(capture.instruction, "instruction");
    requiredText(capture.actor, "actor");

    return this.mutate((state) => {
      const correction: Correction = {
        ...clone(capture),
        schemaVersion: CONTRACT_VERSION,
        id: newId("correction"),
        createdAt: now(),
      };
      state.corrections.push(correction);
      return immutable(clone(correction));
    });
  }

  async getCorrection(id: string): Promise<Correction | undefined> {
    await this.load();
    const correction = this.state.corrections.find((candidate) => candidate.id === id);
    return correction === undefined ? undefined : immutable(clone(correction));
  }

  async listCorrections(): Promise<Correction[]> {
    await this.load();
    return immutable(clone(this.state.corrections));
  }

  async generateProposal(input: GenerateLearningProposalInput): Promise<LearningProposal> {
    requiredText(input.taskId, "taskId");
    requiredTextList(input.correctionIds, "correctionIds");
    if (new Set(input.correctionIds).size !== input.correctionIds.length) {
      throw new ValidationError("correctionIds must be unique");
    }
    requiredText(input.failureClass, "failureClass");
    if (!Array.isArray(input.candidates) || input.candidates.length === 0) {
      throw new ValidationError("candidates must contain at least one entry");
    }
    for (const candidate of input.candidates) {
      validateCandidate(candidate);
    }
    const selected = [...input.candidates].sort((left, right) =>
      PREVENTION_LEVEL_PRIORITY.indexOf(left.preventionLevel) - PREVENTION_LEVEL_PRIORITY.indexOf(right.preventionLevel))[0];
    if (selected === undefined) {
      throw new ValidationError("At least one proposal candidate is required");
    }

    return this.mutate((state) => {
      for (const correctionId of input.correctionIds) {
        const correction = state.corrections.find((candidate) => candidate.id === correctionId);
        if (correction === undefined) {
          throw new ValidationError(`Unknown correction ${correctionId}`);
        }
        if (correction.taskId !== input.taskId) {
          throw new ValidationError(`Correction ${correctionId} belongs to another task`);
        }
      }
      const proposal: LearningProposal = {
        schemaVersion: CONTRACT_VERSION,
        id: newId("learning"),
        revision: 1,
        taskId: input.taskId,
        correctionIds: [...input.correctionIds],
        failureClass: input.failureClass,
        preventionLevel: selected.preventionLevel,
        affectedFiles: [...selected.affectedFiles],
        rationale: selected.rationale,
        verification: [...selected.verification],
        rollback: selected.rollback,
        status: "PENDING",
        createdAt: now(),
      };
      state.proposals.push(proposal);
      return immutable(clone(proposal));
    });
  }

  async getProposal(id: string): Promise<LearningProposal | undefined> {
    await this.load();
    const proposal = this.state.proposals.find((candidate) => candidate.id === id);
    return proposal === undefined ? undefined : immutable(clone(proposal));
  }

  async listProposals(): Promise<LearningProposal[]> {
    await this.load();
    return immutable(clone(this.state.proposals));
  }

  async reviseProposal(id: string, expectedRevision: number, update: LearningProposalUpdate): Promise<LearningProposal> {
    return this.mutate((state) => {
      const proposal = this.requireProposal(state, id);
      this.checkRevision(proposal, expectedRevision);
      if (proposal.status !== "PENDING") {
        throw new ConflictError("A decided learning proposal cannot be revised");
      }
      const revised: LearningProposal = {
        ...proposal,
        ...clone(update),
        id: proposal.id,
        schemaVersion: CONTRACT_VERSION,
        revision: proposal.revision + 1,
        taskId: proposal.taskId,
        correctionIds: proposal.correctionIds,
        failureClass: proposal.failureClass,
        status: "PENDING",
        createdAt: proposal.createdAt,
      };
      validateCandidate(revised);
      state.proposals[state.proposals.indexOf(proposal)] = revised;
      return immutable(clone(revised));
    });
  }

  async decideProposal(id: string, input: LearningDecisionInput): Promise<LearningProposal> {
    requiredText(input.actor, "actor");
    requiredText(input.idempotencyKey, "idempotencyKey");
    if (input.decision !== "APPROVED" && input.decision !== "REJECTED") {
      throw new ValidationError("decision must be APPROVED or REJECTED");
    }
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) {
      throw new ValidationError("expectedRevision must be a positive integer");
    }

    return this.mutate(async (state) => {
      const proposal = this.requireProposal(state, id);
      const requestHash = decisionRequestHash(id, input);
      const previous = state.decisions.find((decision) => decision.idempotencyKey === input.idempotencyKey);
      if (previous !== undefined) {
        if (previous.requestHash !== requestHash) {
          throw new ConflictError("Idempotency key was already used for a different learning decision");
        }
        const decidedProposal = this.requireProposal(state, previous.proposalId);
        return immutable(clone(decidedProposal));
      }

      this.checkRevision(proposal, input.expectedRevision);
      if (proposal.status !== "PENDING") {
        throw new ConflictError(`Learning proposal is already ${proposal.status}`);
      }
      const authenticated = await this.authenticateHuman({
        actor: input.actor,
        credential: input.credential,
        proposal: immutable(clone(proposal)),
        decision: input.decision,
      });
      if (!authenticated) {
        throw new PolicyError("Authenticated human approval is required");
      }

      const timestamp = now();
      const decision: LearningDecisionRecord = {
        schemaVersion: CONTRACT_VERSION,
        id: newId("learning_decision"),
        proposalId: proposal.id,
        proposalRevision: proposal.revision,
        idempotencyKey: input.idempotencyKey,
        requestHash,
        decision: input.decision,
        actor: input.actor,
        at: timestamp,
        ...(input.note === undefined ? {} : { note: input.note }),
      };
      state.decisions.push(decision);
      proposal.status = input.decision;
      proposal.decision = {
        actor: input.actor,
        at: timestamp,
        ...(input.note === undefined ? {} : { note: input.note }),
      };
      return immutable(clone(proposal));
    });
  }

  async approveProposal(id: string, input: Omit<LearningDecisionInput, "decision">): Promise<LearningProposal> {
    return this.decideProposal(id, { ...input, decision: "APPROVED" });
  }

  async rejectProposal(id: string, input: Omit<LearningDecisionInput, "decision">): Promise<LearningProposal> {
    return this.decideProposal(id, { ...input, decision: "REJECTED" });
  }

  async getDecision(idempotencyKey: string): Promise<LearningDecisionRecord | undefined> {
    await this.load();
    const decision = this.state.decisions.find((candidate) => candidate.idempotencyKey === idempotencyKey);
    return decision === undefined ? undefined : immutable(clone(decision));
  }

  async listDecisions(): Promise<LearningDecisionRecord[]> {
    await this.load();
    return immutable(clone(this.state.decisions));
  }

  private requireProposal(state: LearningState, id: string): LearningProposal {
    const proposal = state.proposals.find((candidate) => candidate.id === id);
    if (proposal === undefined) {
      throw new ValidationError(`Unknown learning proposal ${id}`);
    }
    return proposal;
  }

  private checkRevision(proposal: LearningProposal, expectedRevision: number): void {
    if (proposal.revision !== expectedRevision) {
      throw new ConflictError(`Learning proposal revision ${expectedRevision} is stale; current revision is ${proposal.revision}`);
    }
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      this.state = JSON.parse(await readFile(this.filePath, "utf8")) as LearningState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    this.loaded = true;
  }

  private async mutate<T>(mutation: (state: LearningState) => T | Promise<T>): Promise<T> {
    const operation = this.writeQueue.then(async () => {
      await this.load();
      const snapshot = clone(this.state);
      try {
        const result = await mutation(this.state);
        await this.persist();
        return result;
      } catch (error) {
        this.state = snapshot;
        throw error;
      }
    });
    this.writeQueue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async persist(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const temporary = `${this.filePath}.${process.pid}.${newId("tmp")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(temporary, this.filePath);
  }
}

export async function applyLearningProposal(proposal: Readonly<LearningProposal>, applier: LearningApplier): Promise<void> {
  if (proposal.status !== "APPROVED" || proposal.decision === undefined) {
    throw new CrewError("Only an approved learning proposal can be applied", "LEARNING_NOT_APPROVED", "policy");
  }
  await applier.apply(proposal);
}
