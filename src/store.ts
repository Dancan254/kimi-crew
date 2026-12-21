import { DatabaseSync } from "node:sqlite";
import {
  CONTRACT_VERSION,
  type Approval,
  type CompletionReport,
  type Evidence,
  type SteeringEvent,
  type Task,
  type TaskTransition,
  type WorkerActivity,
  type WorkerActivityUpdate,
  type WorkerAssignment,
  type WorkerResult,
  type WorkerSnapshot,
} from "./contracts.js";
import { ConflictError, ValidationError } from "./errors.js";
import { redactEvidence, redactSensitive, withEvidenceIntegrity } from "./evidence.js";
import { canonicalJson, newId, now, stableHash } from "./ids.js";
import { assertTaskTransition, isTerminalState } from "./state-machine.js";

export interface MutationAudit {
  action: string;
  actor: string;
  reason: string;
  evidenceReference?: string;
  at?: string;
  details?: unknown;
}

export interface TaskAuditRecord {
  id: string;
  taskId: string;
  sequence: number;
  action: string;
  fromVersion: number | null;
  toVersion: number;
  actor: string;
  reason: string;
  evidenceReference?: string;
  at: string;
  details?: unknown;
}

export interface VerifiedCandidateRecords {
  implementationTask: Task;
  implementationResult: WorkerResult;
  implementationAudit: MutationAudit;
  reviewTask: Task;
  reviewResult: WorkerResult;
  reviewAudit: MutationAudit;
  evidence: Evidence[];
  expectedVersion: number;
}

interface TaskRow {
  id: string;
  data: string;
}

interface StoredEventRow {
  data: string;
}

interface WorkerAssignmentRow extends StoredEventRow {
  task_id: string;
  registered_at: string;
  updated_at: string;
  completed_at: string | null;
}

export class SQLiteTaskStore {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(filename: string) {
    this.database = new DatabaseSync(filename);
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA synchronous = FULL");
    this.database.exec("PRAGMA busy_timeout = 5000");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        intake_key TEXT NOT NULL UNIQUE,
        intake_hash TEXT NOT NULL,
        state TEXT NOT NULL,
        version INTEGER NOT NULL,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS task_transitions (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE(task_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS task_audit (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        data TEXT NOT NULL,
        UNIQUE(task_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS approvals_task_idx ON approvals(task_id);
      CREATE TABLE IF NOT EXISTS steering_events (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        client_key TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE(task_id, sequence),
        UNIQUE(task_id, client_key)
      );
      CREATE TABLE IF NOT EXISTS worker_results (
        assignment_id TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        result_hash TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY(assignment_id, attempt)
      );
      CREATE INDEX IF NOT EXISTS worker_results_task_idx ON worker_results(task_id);
      CREATE TABLE IF NOT EXISTS worker_assignments (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        registered_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        completed_at TEXT,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS worker_assignments_task_idx ON worker_assignments(task_id);
      CREATE TABLE IF NOT EXISTS worker_activity (
        id TEXT PRIMARY KEY,
        assignment_id TEXT NOT NULL REFERENCES worker_assignments(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS worker_activity_assignment_idx ON worker_activity(assignment_id);
      CREATE TABLE IF NOT EXISTS evidence (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS evidence_task_idx ON evidence(task_id);
      CREATE TABLE IF NOT EXISTS completion_reports (
        task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        data TEXT NOT NULL
      );
    `);
  }

  close(): void {
    if (!this.closed) {
      this.database.close();
      this.closed = true;
    }
  }

  createTask(task: Task, audit: MutationAudit): Task {
    if (task.schemaVersion !== CONTRACT_VERSION || task.version !== 1 || task.state !== "INTAKE") {
      throw new ValidationError("New tasks must use the current schema, version 1, and INTAKE state");
    }
    return this.transaction(() => {
      const existing = this.getTaskRowByIntakeKey(task.intakeKey);
      if (existing) {
        const stored = this.parseTask(existing.data);
        if (stored.intakeHash !== task.intakeHash) {
          throw new ConflictError(`Intake key ${task.intakeKey} is already associated with different input`);
        }
        return stored;
      }

      const at = audit.at ?? task.createdAt;
      const stored: Task = { ...task, createdAt: at, updatedAt: at };
      this.database
        .prepare(
          `INSERT INTO tasks(id, intake_key, intake_hash, state, version, data, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          stored.id,
          stored.intakeKey,
          stored.intakeHash,
          stored.state,
          stored.version,
          canonicalJson(stored),
          stored.createdAt,
          stored.updatedAt,
        );
      const transition: TaskTransition = {
        id: newId("trn"),
        taskId: stored.id,
        sequence: 1,
        fromState: null,
        toState: stored.state,
        fromVersion: null,
        toVersion: 1,
        actor: audit.actor,
        reason: audit.reason,
        ...(audit.evidenceReference ? { evidenceReference: audit.evidenceReference } : {}),
        at,
      };
      this.insertTransition(transition);
      this.insertAudit(stored.id, null, 1, audit, at);
      return stored;
    });
  }

  getTask(taskId: string): Task | undefined {
    const row = this.database.prepare("SELECT id, data FROM tasks WHERE id = ?").get(taskId) as TaskRow | undefined;
    return row ? this.parseTask(row.data) : undefined;
  }

  getTaskByIntakeKey(intakeKey: string): Task | undefined {
    const row = this.getTaskRowByIntakeKey(intakeKey);
    return row ? this.parseTask(row.data) : undefined;
  }

  listTasks(): Task[] {
    const rows = this.database.prepare("SELECT id, data FROM tasks ORDER BY created_at, id").all() as unknown as TaskRow[];
    return rows.map((row) => this.parseTask(row.data));
  }

  updateTask(task: Task, expectedVersion: number, audit: MutationAudit): Task {
    return this.transaction(() => {
      const current = this.requireTask(task.id);
      return this.updateTaskInTransaction(current, task, expectedVersion, audit);
    });
  }

  getTransitions(taskId: string): TaskTransition[] {
    const rows = this.database
      .prepare("SELECT data FROM task_transitions WHERE task_id = ? ORDER BY sequence")
      .all(taskId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as TaskTransition);
  }

  getAudit(taskId: string): TaskAuditRecord[] {
    const rows = this.database
      .prepare("SELECT data FROM task_audit WHERE task_id = ? ORDER BY sequence")
      .all(taskId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as TaskAuditRecord);
  }

  addApproval(task: Task, approval: Approval, expectedVersion: number, audit: MutationAudit): Task {
    if (approval.taskId !== task.id || !task.approvalIds.includes(approval.id)) {
      throw new ValidationError("Approval and task approval references must match");
    }
    return this.transaction(() => {
      if (this.getApproval(approval.id)) {
        throw new ConflictError(`Approval ${approval.id} already exists`);
      }
      const current = this.requireTask(task.id);
      const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit);
      this.insertApproval(approval);
      return stored;
    });
  }

  updateApproval(task: Task, approval: Approval, expectedVersion: number, audit: MutationAudit): Task {
    if (approval.taskId !== task.id) {
      throw new ValidationError("Approval task does not match the updated task");
    }
    return this.transaction(() => {
      if (!this.getApproval(approval.id)) {
        throw new ValidationError(`Unknown approval ${approval.id}`);
      }
      const current = this.requireTask(task.id);
      const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit);
      this.persistApproval(approval);
      return stored;
    });
  }

  getApproval(approvalId: string): Approval | undefined {
    const row = this.database.prepare("SELECT data FROM approvals WHERE id = ?").get(approvalId) as
      | StoredEventRow
      | undefined;
    return row ? (JSON.parse(row.data) as Approval) : undefined;
  }

  listApprovals(taskId: string): Approval[] {
    const rows = this.database
      .prepare("SELECT data FROM approvals WHERE task_id = ? ORDER BY json_extract(data, '$.requestedAt'), id")
      .all(taskId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as Approval);
  }

  addSteeringEvent(task: Task, event: SteeringEvent, expectedVersion: number, audit: MutationAudit): Task {
    if (event.taskId !== task.id || !task.steeringIds.includes(event.id)) {
      throw new ValidationError("Steering event and task steering references must match");
    }
    return this.transaction(() => {
      const current = this.requireTask(task.id);
      const existing = this.getSteeringEvent(event.taskId, event.clientKey);
      if (existing) {
        if (steeringRequestHash(existing) !== steeringRequestHash(event)) {
          throw new ConflictError(`Steering client key ${event.clientKey} was reused with different input`);
        }
        return current;
      }
      const nextSequence = this.nextSteeringSequence(task.id);
      if (event.sequence !== nextSequence) {
        throw new ConflictError(`Steering sequence must be ${nextSequence}`);
      }
      const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit, true);
      this.database
        .prepare("INSERT INTO steering_events(id, task_id, sequence, client_key, data) VALUES (?, ?, ?, ?, ?)")
        .run(event.id, event.taskId, event.sequence, event.clientKey, canonicalJson(event));
      return stored;
    });
  }

  getSteeringEvent(taskId: string, clientKey: string): SteeringEvent | undefined {
    const row = this.database
      .prepare("SELECT data FROM steering_events WHERE task_id = ? AND client_key = ?")
      .get(taskId, clientKey) as StoredEventRow | undefined;
    return row ? (JSON.parse(row.data) as SteeringEvent) : undefined;
  }

  listSteeringEvents(taskId: string): SteeringEvent[] {
    const rows = this.database
      .prepare("SELECT data FROM steering_events WHERE task_id = ? ORDER BY sequence")
      .all(taskId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as SteeringEvent);
  }

  updateSteeringEvent(event: SteeringEvent, audit: MutationAudit): SteeringEvent {
    return this.transaction(() => {
      const currentEvent = this.getSteeringEventById(event.id);
      if (!currentEvent) {
        throw new ValidationError(`Unknown steering event ${event.id}`);
      }
      assertImmutableSteeringHistory(currentEvent, event);
      assertSteeringStatusTransition(currentEvent, event);
      if (canonicalJson(currentEvent) === canonicalJson(event)) {
        return currentEvent;
      }
      const currentTask = this.requireTask(event.taskId);
      this.updateTaskInTransaction(currentTask, currentTask, currentTask.version, {
        ...audit,
        details: {
          steeringId: event.id,
          fromStatus: currentEvent.status,
          toStatus: event.status,
          ...(audit.details === undefined ? {} : { detail: audit.details }),
        },
      }, true);
      this.database.prepare("UPDATE steering_events SET data = ? WHERE id = ?").run(canonicalJson(event), event.id);
      return event;
    });
  }

  registerWorkerAssignment(task: Task, assignment: WorkerAssignment, expectedVersion: number, audit: MutationAudit): Task {
    if (assignment.taskId !== task.id || !task.workerIds.includes(assignment.id)) {
      throw new ValidationError("Worker assignment and task worker references must match");
    }
    return this.transaction(() => {
      const current = this.requireTask(task.id);
      const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit);
      const at = audit.at ?? stored.updatedAt;
      this.saveWorkerAssignmentInTransaction(assignment, at);
      this.insertWorkerActivity(assignment, {
        kind: "REGISTERED",
        summary: `${humanWorkerRole(assignment.role)} worker started`,
        at,
      });
      return stored;
    });
  }

  observeWorkerActivity(assignment: WorkerAssignment, update: WorkerActivityUpdate): WorkerActivity {
    return this.transaction(() => {
      this.requireTask(assignment.taskId);
      const at = update.at ?? now();
      this.saveWorkerAssignmentInTransaction(assignment, at);
      const activity = this.insertWorkerActivity(assignment, { ...update, at });
      if (update.kind === "FAILED" || update.kind === "CANCELLED" || update.kind === "COMPLETED") {
        const status = update.kind === "FAILED" ? "FAILED" : update.kind === "CANCELLED" ? "CANCELLED" : "COMPLETED";
        this.database
          .prepare("UPDATE worker_assignments SET data = ?, completed_at = ? WHERE id = ?")
          .run(canonicalJson({ ...assignment, status }), at, assignment.id);
      }
      return activity;
    });
  }

  getWorkerAssignment(assignmentId: string): WorkerAssignment | undefined {
    const row = this.database.prepare("SELECT data FROM worker_assignments WHERE id = ?").get(assignmentId) as
      | StoredEventRow
      | undefined;
    return row ? (JSON.parse(row.data) as WorkerAssignment) : undefined;
  }

  listWorkerActivity(assignmentId: string): WorkerActivity[] {
    const rows = this.database
      .prepare("SELECT data FROM worker_activity WHERE assignment_id = ? ORDER BY rowid")
      .all(assignmentId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as WorkerActivity);
  }

  listWorkers(taskId?: string): WorkerSnapshot[] {
    const rows = (taskId === undefined
      ? this.database.prepare("SELECT task_id, data, registered_at, updated_at, completed_at FROM worker_assignments ORDER BY registered_at DESC, id").all()
      : this.database.prepare("SELECT task_id, data, registered_at, updated_at, completed_at FROM worker_assignments WHERE task_id = ? ORDER BY registered_at DESC, id").all(taskId)) as unknown as WorkerAssignmentRow[];
    return rows.map((row) => {
      const assignment = JSON.parse(row.data) as WorkerAssignment;
      const storedResult = this.getWorkerResult(assignment.id, assignment.attempt);
      const result = storedResult ? redactWorkerResult(storedResult) : undefined;
      return {
        assignment,
        ...(result ? { result } : {}),
        registeredAt: row.registered_at,
        updatedAt: row.updated_at,
        ...(row.completed_at ? { completedAt: row.completed_at } : {}),
        activities: this.listWorkerActivity(assignment.id),
      };
    });
  }

  addWorkerResult(task: Task, result: WorkerResult, expectedVersion: number, audit: MutationAudit): Task {
    if (result.taskId !== task.id || !task.workerIds.includes(result.assignmentId)) {
      throw new ValidationError("Worker result and task worker references must match");
    }
    return this.transaction(() => {
      const current = this.requireTask(task.id);
      if (isTerminalState(current.state)) {
        return current;
      }
      return this.addWorkerResultInTransaction(current, task, result, expectedVersion, audit);
    });
  }

  recordVerifiedCandidate(records: VerifiedCandidateRecords): Task {
    if (
      records.implementationResult.taskId !== records.implementationTask.id ||
      records.reviewResult.taskId !== records.reviewTask.id ||
      records.implementationTask.id !== records.reviewTask.id
    ) {
      throw new ValidationError("Verified candidate records must belong to one task");
    }
    return this.transaction(() => {
      const current = this.requireTask(records.implementationTask.id);
      for (const evidence of records.evidence) {
        this.saveEvidenceInTransaction(evidence);
      }
      const implementation = this.addWorkerResultInTransaction(
        current,
        records.implementationTask,
        records.implementationResult,
        records.expectedVersion,
        records.implementationAudit,
      );
      return this.addWorkerResultInTransaction(
        implementation,
        records.reviewTask,
        records.reviewResult,
        implementation.version,
        records.reviewAudit,
      );
    });
  }

  saveEvidence(evidence: Evidence, audit?: MutationAudit): Evidence {
    const normalized = normalizeEvidence(evidence);
    const mutationAudit: MutationAudit = audit ?? {
      action: "evidence.saved",
      actor: normalized.source,
      reason: "Evidence record saved",
      evidenceReference: normalized.id,
      at: normalized.timestamp,
    };
    return this.transaction(() => {
      const existing = this.getEvidence(normalized.id);
      if (existing) {
        if (stableHash(existing) !== stableHash(normalized)) {
          throw new ConflictError(`Evidence ${normalized.id} already exists with different content`);
        }
        return existing;
      }
      const current = this.requireTask(normalized.taskId);
      const next: Task = {
        ...current,
        evidenceIds: current.evidenceIds.includes(normalized.id)
          ? current.evidenceIds
          : [...current.evidenceIds, normalized.id],
      };
      this.updateTaskInTransaction(current, next, current.version, mutationAudit);
      this.saveEvidenceInTransaction(normalized);
      return normalized;
    });
  }

  getEvidence(evidenceId: string): Evidence | undefined {
    const row = this.database.prepare("SELECT data FROM evidence WHERE id = ?").get(evidenceId) as
      | StoredEventRow
      | undefined;
    return row ? (JSON.parse(row.data) as Evidence) : undefined;
  }

  listEvidence(taskId: string): Evidence[] {
    const rows = this.database
      .prepare("SELECT data FROM evidence WHERE task_id = ? ORDER BY rowid")
      .all(taskId) as unknown as StoredEventRow[];
    return rows.map((row) => JSON.parse(row.data) as Evidence);
  }

  getWorkerResult(assignmentId: string, attempt: number): WorkerResult | undefined {
    const row = this.database
      .prepare("SELECT data FROM worker_results WHERE assignment_id = ? AND attempt = ?")
      .get(assignmentId, attempt) as StoredEventRow | undefined;
    return row ? (JSON.parse(row.data) as WorkerResult) : undefined;
  }

  completeTask(
    task: Task,
    report: CompletionReport,
    expectedVersion: number,
    audit: MutationAudit,
  ): Task {
    if (task.state !== "COMPLETED") {
      throw new ValidationError("A completion report requires a completed task");
    }
    return this.transaction(() => {
      const current = this.requireTask(task.id);
      if (this.getCompletionReport(task.id)) {
        throw new ConflictError(`Task ${task.id} already has a completion report`);
      }
      const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit);
      this.database
        .prepare("INSERT INTO completion_reports(task_id, data) VALUES (?, ?)")
        .run(task.id, canonicalJson(report));
      return stored;
    });
  }

  getCompletionReport(taskId: string): CompletionReport | undefined {
    const row = this.database.prepare("SELECT data FROM completion_reports WHERE task_id = ?").get(taskId) as
      | StoredEventRow
      | undefined;
    return row ? (JSON.parse(row.data) as CompletionReport) : undefined;
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  private saveWorkerAssignmentInTransaction(assignment: WorkerAssignment, at: string): void {
    const existing = this.getWorkerAssignment(assignment.id);
    if (existing) {
      if (existing.taskId !== assignment.taskId || existing.attempt !== assignment.attempt || existing.role !== assignment.role) {
        throw new ConflictError(`Worker assignment ${assignment.id} is already associated with different work`);
      }
      return;
    }
    this.database
      .prepare(`INSERT INTO worker_assignments(id, task_id, registered_at, updated_at, completed_at, data)
                VALUES (?, ?, ?, ?, NULL, ?)`)
      .run(assignment.id, assignment.taskId, at, at, canonicalJson(assignment));
  }

  private insertWorkerActivity(assignment: WorkerAssignment, update: WorkerActivityUpdate): WorkerActivity {
    const summary = redactSensitive(update.summary.trim()).slice(0, 500);
    if (!summary) throw new ValidationError("Worker activity requires a nonempty summary");
    const detail = update.detail?.trim() ? redactSensitive(update.detail.trim()).slice(0, 2000) : undefined;
    const activity: WorkerActivity = {
      schemaVersion: CONTRACT_VERSION,
      id: newId("wact"),
      taskId: assignment.taskId,
      assignmentId: assignment.id,
      attempt: assignment.attempt,
      role: assignment.role,
      kind: update.kind,
      summary: summary.slice(0, 500),
      ...(detail ? { detail } : {}),
      at: update.at ?? now(),
    };
    this.database
      .prepare("INSERT INTO worker_activity(id, assignment_id, task_id, data) VALUES (?, ?, ?, ?)")
      .run(activity.id, activity.assignmentId, activity.taskId, canonicalJson(activity));
    this.database
      .prepare("UPDATE worker_assignments SET updated_at = ? WHERE id = ?")
      .run(activity.at, assignment.id);
    return activity;
  }

  private completeWorkerAssignment(result: WorkerResult, at: string): void {
    const assignment = this.getWorkerAssignment(result.assignmentId);
    if (!assignment) return;
    const status = result.outcome === "COMPLETED" ? "COMPLETED" : "FAILED";
    const completed: WorkerAssignment = { ...assignment, status };
    this.database
      .prepare("UPDATE worker_assignments SET data = ?, updated_at = ?, completed_at = ? WHERE id = ?")
      .run(canonicalJson(completed), at, at, assignment.id);
    const completionDetail = [
      result.changedFiles.length ? `${result.changedFiles.length} changed file${result.changedFiles.length === 1 ? "" : "s"}` : "",
      result.verification.length ? `${result.verification.length} reported verification command${result.verification.length === 1 ? "" : "s"}` : "",
      result.blockers.length ? `${result.blockers.length} blocker${result.blockers.length === 1 ? "" : "s"}` : "",
    ].filter(Boolean).join(" · ");
    this.insertWorkerActivity(completed, {
      kind: status === "COMPLETED" ? "COMPLETED" : "FAILED",
      summary: result.summary || `${humanWorkerRole(assignment.role)} worker ${status.toLowerCase()}`,
      ...(completionDetail ? { detail: completionDetail } : {}),
      at,
    });
  }

  private completeWorkersForTerminalTask(task: Task, at: string): void {
    for (const snapshot of this.listWorkers(task.id)) {
      if (snapshot.assignment.status !== "RUNNING" && snapshot.assignment.status !== "PENDING") continue;
      const status: WorkerAssignment["status"] = task.state === "CANCELLED" ? "CANCELLED" : "FAILED";
      const assignment = { ...snapshot.assignment, status };
      this.database
        .prepare("UPDATE worker_assignments SET data = ?, updated_at = ?, completed_at = ? WHERE id = ?")
        .run(canonicalJson(assignment), at, at, assignment.id);
      this.insertWorkerActivity(assignment, {
        kind: status === "CANCELLED" ? "CANCELLED" : "FAILED",
        summary: `${humanWorkerRole(assignment.role)} worker ${status.toLowerCase()} with its task`,
        at,
      });
    }
  }

  private addWorkerResultInTransaction(
    current: Task,
    task: Task,
    result: WorkerResult,
    expectedVersion: number,
    audit: MutationAudit,
  ): Task {
    const resultHash = stableHash(result);
    const existing = this.getWorkerResult(result.assignmentId, result.attempt);
    if (existing) {
      if (stableHash(existing) !== resultHash) {
        throw new ConflictError("Worker assignment attempt already has a different result");
      }
      return current;
    }
    const stored = this.updateTaskInTransaction(current, task, expectedVersion, audit);
    this.database
      .prepare(
        `INSERT INTO worker_results(assignment_id, attempt, task_id, result_hash, data)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(result.assignmentId, result.attempt, result.taskId, resultHash, canonicalJson(result));
    this.completeWorkerAssignment(result, stored.updatedAt);
    return stored;
  }

  private saveEvidenceInTransaction(evidence: Evidence): void {
    const normalized = normalizeEvidence(evidence);
    const existing = this.getEvidence(normalized.id);
    if (existing) {
      if (existing.taskId !== normalized.taskId || stableHash(existing) !== stableHash(normalized)) {
        throw new ConflictError(`Evidence ${normalized.id} already exists with different content`);
      }
      return;
    }
    this.database
      .prepare("INSERT INTO evidence(id, task_id, data) VALUES (?, ?, ?)")
      .run(normalized.id, normalized.taskId, canonicalJson(normalized));
  }

  private updateTaskInTransaction(
    current: Task,
    task: Task,
    expectedVersion: number,
    audit: MutationAudit,
    allowTerminalMetadata = false,
  ): Task {
    if (current.version !== expectedVersion) {
      throw new ConflictError(`Task ${current.id} is at version ${current.version}, expected ${expectedVersion}`);
    }
    if (isTerminalState(current.state)) {
      if (!allowTerminalMetadata || current.state !== task.state) {
        throw new ConflictError(`Terminal task ${current.id} cannot be modified`);
      }
    }
    if (
      current.id !== task.id ||
      current.intakeKey !== task.intakeKey ||
      current.intakeHash !== task.intakeHash ||
      current.correlationId !== task.correlationId
    ) {
      throw new ValidationError("Task identity and intake fields are immutable");
    }
    if (current.state !== task.state) {
      assertTaskTransition(current, task.state);
    }

    const at = audit.at ?? now();
    const stored: Task = { ...task, version: current.version + 1, updatedAt: at };
    if (isTerminalState(stored.state)) {
      delete stored.activeAssignmentId;
    }
    const update = this.database
      .prepare("UPDATE tasks SET state = ?, version = ?, data = ?, updated_at = ? WHERE id = ? AND version = ?")
      .run(stored.state, stored.version, canonicalJson(stored), at, stored.id, expectedVersion);
    if (update.changes !== 1) {
      throw new ConflictError(`Task ${stored.id} was modified concurrently`);
    }

    if (current.state !== stored.state) {
      this.insertTransition({
        id: newId("trn"),
        taskId: stored.id,
        sequence: stored.version,
        fromState: current.state,
        toState: stored.state,
        fromVersion: current.version,
        toVersion: stored.version,
        actor: audit.actor,
        reason: audit.reason,
        ...(audit.evidenceReference ? { evidenceReference: audit.evidenceReference } : {}),
        at,
      });
    }
    this.insertAudit(stored.id, current.version, stored.version, audit, at);
    this.expireSupersededSpecificationApprovals(stored, audit, at);
    if (stored.state === "CANCELLED") {
      this.skipQueuedSteering(stored.id, audit, at);
    }
    if (stored.state === "BLOCKED") {
      this.expirePendingApprovals(stored.id, audit, at);
    }
    if (isTerminalState(stored.state)) {
      this.cancelPendingApprovals(stored.id, audit, at);
      this.completeWorkersForTerminalTask(stored, at);
    }
    return stored;
  }

  private expireSupersededSpecificationApprovals(task: Task, audit: MutationAudit, at: string): void {
    const specificationHash = task.specification ? stableHash(task.specification) : undefined;
    for (const approval of this.listApprovals(task.id)) {
      if (
        approval.kind === "SPECIFICATION" &&
        approval.status === "PENDING" &&
        approval.actionDigest !== specificationHash
      ) {
        this.persistApproval({ ...approval, status: "EXPIRED", decidedBy: audit.actor, decidedAt: at });
      }
    }
  }

  private expirePendingApprovals(taskId: string, audit: MutationAudit, at: string): void {
    for (const approval of this.listApprovals(taskId)) {
      if (approval.status === "PENDING") {
        this.persistApproval({ ...approval, status: "EXPIRED", decidedBy: audit.actor, decidedAt: at });
      }
    }
  }

  private cancelPendingApprovals(taskId: string, audit: MutationAudit, at: string): void {
    for (const approval of this.listApprovals(taskId)) {
      if (approval.status === "PENDING") {
        this.persistApproval({ ...approval, status: "CANCELLED", decidedBy: audit.actor, decidedAt: at });
      }
    }
  }

  private skipQueuedSteering(taskId: string, audit: MutationAudit, at: string): void {
    for (const event of this.listSteeringEvents(taskId)) {
      if (event.intent === "queue" && event.status !== "SKIPPED") {
        this.database.prepare("UPDATE steering_events SET data = ? WHERE id = ?").run(
          canonicalJson({
            ...event,
            status: "SKIPPED",
            observedAt: at,
            detail: `Skipped after cancellation by ${audit.actor}`,
          } satisfies SteeringEvent),
          event.id,
        );
      }
    }
  }

  private insertTransition(transition: TaskTransition): void {
    this.database
      .prepare("INSERT INTO task_transitions(id, task_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(transition.id, transition.taskId, transition.sequence, canonicalJson(transition));
  }

  private insertAudit(
    taskId: string,
    fromVersion: number | null,
    toVersion: number,
    audit: MutationAudit,
    at: string,
  ): void {
    const record: TaskAuditRecord = {
      id: newId("aud"),
      taskId,
      sequence: toVersion,
      action: audit.action,
      fromVersion,
      toVersion,
      actor: audit.actor,
      reason: audit.reason,
      ...(audit.evidenceReference ? { evidenceReference: audit.evidenceReference } : {}),
      at,
      ...(audit.details === undefined ? {} : { details: audit.details }),
    };
    this.database
      .prepare("INSERT INTO task_audit(id, task_id, sequence, data) VALUES (?, ?, ?, ?)")
      .run(record.id, taskId, record.sequence, canonicalJson(record));
  }

  private insertApproval(approval: Approval): void {
    this.database
      .prepare("INSERT INTO approvals(id, task_id, status, data) VALUES (?, ?, ?, ?)")
      .run(approval.id, approval.taskId, approval.status, canonicalJson(approval));
  }

  private persistApproval(approval: Approval): void {
    this.database
      .prepare("UPDATE approvals SET status = ?, data = ? WHERE id = ?")
      .run(approval.status, canonicalJson(approval), approval.id);
  }

  private nextSteeringSequence(taskId: string): number {
    const row = this.database
      .prepare("SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM steering_events WHERE task_id = ?")
      .get(taskId) as { sequence: number };
    return row.sequence;
  }

  private getTaskRowByIntakeKey(intakeKey: string): TaskRow | undefined {
    return this.database.prepare("SELECT id, data FROM tasks WHERE intake_key = ?").get(intakeKey) as
      | TaskRow
      | undefined;
  }

  private getSteeringEventById(eventId: string): SteeringEvent | undefined {
    const row = this.database.prepare("SELECT data FROM steering_events WHERE id = ?").get(eventId) as
      | StoredEventRow
      | undefined;
    return row ? (JSON.parse(row.data) as SteeringEvent) : undefined;
  }

  private requireTask(taskId: string): Task {
    const task = this.getTask(taskId);
    if (!task) {
      throw new ValidationError(`Unknown task ${taskId}`);
    }
    return task;
  }

  private parseTask(data: string): Task {
    return JSON.parse(data) as Task;
  }
}

function redactWorkerResult(result: WorkerResult): WorkerResult {
  return {
    ...result,
    claims: result.claims.map((value) => redactSensitive(value)),
    observations: result.observations.map((value) => redactSensitive(value)),
    changedFiles: result.changedFiles.map((value) => redactSensitive(value)),
    verification: result.verification.map((command) => ({
      ...command,
      argv: command.argv.map((value) => redactSensitive(value)),
      cwd: redactSensitive(command.cwd),
      stdout: redactSensitive(command.stdout),
      stderr: redactSensitive(command.stderr),
    })),
    blockers: result.blockers.map((value) => redactSensitive(value)),
    limitations: result.limitations.map((value) => redactSensitive(value)),
    summary: redactSensitive(result.summary),
  };
}

function humanWorkerRole(role: WorkerAssignment["role"]): string {
  return role.charAt(0).toUpperCase() + role.slice(1);
}

function steeringRequestHash(event: SteeringEvent): string {
  return stableHash({
    taskId: event.taskId,
    clientKey: event.clientKey,
    intent: event.intent,
    instruction: event.instruction,
    actor: event.actor,
  });
}

function normalizeEvidence(evidence: Evidence): Evidence {
  return withEvidenceIntegrity(redactEvidence(evidence));
}

const STEERING_STATUS_TRANSITIONS: Readonly<Record<SteeringEvent["status"], readonly SteeringEvent["status"][]>> = {
  RECEIVED: ["SUBMITTED", "DEFERRED"],
  SUBMITTED: ["ACCEPTED", "DEFERRED", "FAILED"],
  ACCEPTED: ["OBSERVED"],
  DEFERRED: ["SUBMITTED", "OBSERVED"],
  FAILED: ["OBSERVED"],
  OBSERVED: [],
  SKIPPED: [],
};

function assertImmutableSteeringHistory(current: SteeringEvent, next: SteeringEvent): void {
  if (
    current.schemaVersion !== next.schemaVersion ||
    current.id !== next.id ||
    current.taskId !== next.taskId ||
    current.sequence !== next.sequence ||
    current.clientKey !== next.clientKey ||
    current.intent !== next.intent ||
    current.instruction !== next.instruction ||
    current.actor !== next.actor ||
    current.receivedAt !== next.receivedAt
  ) {
    throw new ConflictError("Steering receipt identity, actor, instruction, and received timestamp are immutable");
  }
  for (const field of ["submittedAt", "acceptedAt", "observedAt"] as const) {
    if (current[field] !== undefined && current[field] !== next[field]) {
      throw new ConflictError(`Steering ${field} is immutable once recorded`);
    }
  }
}

function assertSteeringStatusTransition(current: SteeringEvent, next: SteeringEvent): void {
  if (current.status === next.status && canonicalJson(current) === canonicalJson(next)) {
    return;
  }
  if (!STEERING_STATUS_TRANSITIONS[current.status].includes(next.status)) {
    throw new ConflictError(`Illegal steering status transition from ${current.status} to ${next.status}`);
  }
  if (next.status === "SUBMITTED" && !next.submittedAt) {
    throw new ValidationError("Submitted steering events require submittedAt");
  }
  if (next.status === "ACCEPTED" && !next.acceptedAt) {
    throw new ValidationError("Accepted steering events require acceptedAt");
  }
  if (next.status === "OBSERVED" && !next.observedAt) {
    throw new ValidationError("Observed steering events require observedAt");
  }
}
