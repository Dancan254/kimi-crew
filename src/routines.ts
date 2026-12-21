import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CONTRACT_VERSION, type Budget, type Routine } from "./contracts.js";
import { ConflictError, CrewError, PolicyError, ValidationError } from "./errors.js";
import { newId, now, stableHash } from "./ids.js";

export type RoutineInvocationStatus = "RUNNING" | "COMPLETED" | "FAILED";

export interface RoutineInvocation {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  routineId: string;
  routineRevision: number;
  idempotencyKey: string;
  source: "manual" | "github";
  deliveryId?: string;
  input: unknown;
  inputHash: string;
  status: RoutineInvocationStatus;
  attempts: number;
  modelTokens: number;
  result?: unknown;
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface RoutineEventReceipt {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  key: string;
  routineId: string;
  invocationId: string;
  type: "RECEIVED" | "STARTED" | "ATTEMPT" | "COMPLETED" | "FAILED";
  attempt?: number;
  detail?: string;
  createdAt: string;
}

export interface RoutineExecutionContext {
  invocationId: string;
  routine: Readonly<Routine>;
  input: unknown;
  attempt: number;
  signal: AbortSignal;
  startedAt: string;
  deadlineAt: string;
  remainingModelTokens?: number;
}

export interface RoutineExecutionResult {
  value?: unknown;
  modelTokens?: number;
}

export type RoutineExecutor = (
  context: RoutineExecutionContext,
) => Promise<RoutineExecutionResult | unknown> | RoutineExecutionResult | unknown;

export interface InvokeRoutineOptions {
  idempotencyKey: string;
  input?: unknown;
  executor?: RoutineExecutor;
}

export interface GithubInvocationOptions extends Omit<InvokeRoutineOptions, "idempotencyKey"> {
  deliveryId: string;
}

export type RoutineDefinition = Omit<Routine, "schemaVersion" | "id" | "revision" | "createdAt" | "updatedAt">;
export type RoutineUpdate = Partial<Omit<RoutineDefinition, "state">>;

interface RoutineState {
  routines: Routine[];
  invocations: RoutineInvocation[];
  receipts: RoutineEventReceipt[];
}

interface ActiveInvocation {
  promise: Promise<RoutineInvocation>;
}

interface Waiter {
  routineId: string;
  limit: number;
  grant: () => void;
}

const EMPTY_STATE: RoutineState = { routines: [], invocations: [], receipts: [] };

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function requiredText(value: string, field: string): string {
  if (value.trim().length === 0) {
    throw new ValidationError(`${field} is required`);
  }
  return value;
}

function validateBudget(budget: Budget): void {
  for (const field of ["maxWorkers", "maxRuntimeMs", "maxRetries"] as const) {
    if (!Number.isSafeInteger(budget[field]) || budget[field] < (field === "maxRetries" ? 0 : 1)) {
      throw new ValidationError(`${field} must be ${field === "maxRetries" ? "a non-negative" : "a positive"} integer`);
    }
  }
  if (budget.maxModelTokens !== undefined && (!Number.isSafeInteger(budget.maxModelTokens) || budget.maxModelTokens < 1)) {
    throw new ValidationError("maxModelTokens must be a positive integer");
  }
}

function validateRoutine(routine: Routine): void {
  requiredText(routine.name, "name");
  requiredText(routine.workflow, "workflow");
  validateBudget(routine.budget);
  if (routine.trigger.repository !== undefined) {
    requiredText(routine.trigger.repository, "trigger.repository");
  }
}

function executionResult(value: RoutineExecutionResult | unknown): RoutineExecutionResult {
  if (typeof value === "object" && value !== null && ("value" in value || "modelTokens" in value)) {
    return value as RoutineExecutionResult;
  }
  return { value };
}

export class RoutineStore {
  readonly filePath: string;
  private state: RoutineState = clone(EMPTY_STATE);
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();
  private readonly active = new Map<string, ActiveInvocation>();
  private readonly running = new Map<string, number>();
  private readonly waiters: Waiter[] = [];

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  async createRoutine(definition: RoutineDefinition): Promise<Routine> {
    return this.mutate((state) => {
      const timestamp = now();
      const routine: Routine = {
        ...clone(definition),
        schemaVersion: CONTRACT_VERSION,
        id: newId("routine"),
        revision: 1,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      validateRoutine(routine);
      if (state.routines.some((candidate) => candidate.name === routine.name)) {
        throw new ConflictError(`Routine named ${routine.name} already exists`);
      }
      state.routines.push(routine);
      return clone(routine);
    });
  }

  async getRoutine(id: string): Promise<Routine | undefined> {
    await this.load();
    const routine = this.state.routines.find((candidate) => candidate.id === id);
    return routine === undefined ? undefined : clone(routine);
  }

  async listRoutines(): Promise<Routine[]> {
    await this.load();
    return clone(this.state.routines);
  }

  async updateRoutine(id: string, expectedRevision: number, update: RoutineUpdate): Promise<Routine> {
    return this.mutate((state) => {
      const routine = this.requireRoutine(state, id);
      this.checkRevision(routine, expectedRevision);
      const revised: Routine = {
        ...routine,
        ...clone(update),
        id: routine.id,
        schemaVersion: CONTRACT_VERSION,
        revision: routine.revision + 1,
        state: routine.state,
        createdAt: routine.createdAt,
        updatedAt: now(),
      };
      validateRoutine(revised);
      state.routines[state.routines.indexOf(routine)] = revised;
      return clone(revised);
    });
  }

  async pauseRoutine(id: string, expectedRevision?: number): Promise<Routine> {
    return this.setPaused(id, true, expectedRevision);
  }

  async resumeRoutine(id: string, expectedRevision?: number): Promise<Routine> {
    return this.setPaused(id, false, expectedRevision);
  }

  async invokeManual(routineId: string, options: InvokeRoutineOptions): Promise<RoutineInvocation> {
    return this.invoke(routineId, { ...options, source: "manual" });
  }

  async invokeFromGithub(routineId: string, options: GithubInvocationOptions): Promise<RoutineInvocation> {
    requiredText(options.deliveryId, "deliveryId");
    return this.invoke(routineId, {
      ...options,
      source: "github",
      idempotencyKey: `github:${options.deliveryId}:${routineId}`,
    });
  }

  async getInvocation(id: string): Promise<RoutineInvocation | undefined> {
    await this.load();
    const invocation = this.state.invocations.find((candidate) => candidate.id === id);
    return invocation === undefined ? undefined : clone(invocation);
  }

  async listReceipts(invocationId?: string): Promise<RoutineEventReceipt[]> {
    await this.load();
    return clone(this.state.receipts.filter((receipt) => invocationId === undefined || receipt.invocationId === invocationId));
  }

  private async setPaused(id: string, paused: boolean, expectedRevision?: number): Promise<Routine> {
    return this.mutate((state) => {
      const routine = this.requireRoutine(state, id);
      if (expectedRevision !== undefined) {
        this.checkRevision(routine, expectedRevision);
      }
      const desiredState = paused ? "PAUSED" : "ACTIVE";
      if (routine.state === desiredState) {
        return clone(routine);
      }
      const revised = { ...routine, state: desiredState, revision: routine.revision + 1, updatedAt: now() } as Routine;
      state.routines[state.routines.indexOf(routine)] = revised;
      return clone(revised);
    });
  }

  private async invoke(
    routineId: string,
    options: InvokeRoutineOptions & { source: "manual" | "github"; deliveryId?: string },
  ): Promise<RoutineInvocation> {
    requiredText(options.idempotencyKey, "idempotencyKey");
    const input = options.input === undefined ? null : clone(options.input);
    const inputHash = stableHash(input);
    const key = `${routineId}:${options.idempotencyKey}`;

    const existingActive = this.active.get(key);
    if (existingActive !== undefined) {
      return existingActive.promise;
    }

    const invocation = await this.mutate((state) => {
      const existing = state.invocations.find((candidate) => candidate.routineId === routineId && candidate.idempotencyKey === options.idempotencyKey);
      if (existing !== undefined) {
        if (existing.inputHash !== inputHash || existing.source !== options.source) {
          throw new ConflictError("Idempotency key was already used with different invocation input");
        }
        return clone(existing);
      }
      const routine = this.requireRoutine(state, routineId);
      if (routine.state === "PAUSED") {
        throw new PolicyError(`Routine ${routineId} is paused`);
      }
      if (options.executor === undefined) {
        throw new ValidationError("An executor is required for a new invocation");
      }
      const timestamp = now();
      const created: RoutineInvocation = {
        schemaVersion: CONTRACT_VERSION,
        id: newId("invocation"),
        routineId,
        routineRevision: routine.revision,
        idempotencyKey: options.idempotencyKey,
        source: options.source,
        ...(options.deliveryId === undefined ? {} : { deliveryId: options.deliveryId }),
        input,
        inputHash,
        status: "RUNNING",
        attempts: 0,
        modelTokens: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      state.invocations.push(created);
      this.appendReceipt(state, created, "RECEIVED");
      return clone(created);
    });

    if (invocation.status !== "RUNNING" || invocation.attempts > 0) {
      return invocation;
    }

    const concurrent = this.active.get(key);
    if (concurrent !== undefined) {
      return concurrent.promise;
    }
    if (options.executor === undefined) {
      throw new ValidationError("An executor is required to resume a received invocation");
    }
    const promise = this.execute(invocation, options.executor);
    this.active.set(key, { promise });
    try {
      return await promise;
    } finally {
      this.active.delete(key);
    }
  }

  private async execute(invocation: RoutineInvocation, executor: RoutineExecutor): Promise<RoutineInvocation> {
    const routine = await this.getRoutine(invocation.routineId);
    if (routine === undefined) {
      return this.failInvocation(invocation, new CrewError(`Routine ${invocation.routineId} no longer exists`, "ROUTINE_NOT_FOUND", "validation"));
    }

    const release = await this.acquireWorker(routine.id, routine.budget.maxWorkers);
    let current = invocation;
    let totalTokens = invocation.modelTokens;
    let lastError: unknown;
    try {
      current = await this.mutate((state) => {
        const stored = this.requireInvocation(state, invocation.id);
        const timestamp = now();
        stored.updatedAt = timestamp;
        this.appendReceipt(state, stored, "STARTED");
        return clone(stored);
      });

      for (let attempt = 1; attempt <= routine.budget.maxRetries + 1; attempt += 1) {
        const startedAt = now();
        const deadline = Date.now() + routine.budget.maxRuntimeMs;
        const controller = new AbortController();
        let timeout: NodeJS.Timeout | undefined;
        try {
          current = await this.mutate((state) => {
            const stored = this.requireInvocation(state, invocation.id);
            stored.attempts = attempt;
            stored.updatedAt = startedAt;
            this.appendReceipt(state, stored, "ATTEMPT", attempt);
            return clone(stored);
          });
          const remainingModelTokens = routine.budget.maxModelTokens === undefined
            ? undefined
            : Math.max(0, routine.budget.maxModelTokens - totalTokens);
          if (remainingModelTokens === 0) {
            throw new CrewError("Model token budget exhausted", "BUDGET_EXHAUSTED", "policy");
          }
          const context: RoutineExecutionContext = {
            invocationId: invocation.id,
            routine,
            input: clone(invocation.input),
            attempt,
            signal: controller.signal,
            startedAt,
            deadlineAt: new Date(deadline).toISOString(),
            ...(remainingModelTokens === undefined ? {} : { remainingModelTokens }),
          };
          const execution = Promise.resolve().then(() => executor(context));
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort();
              reject(new CrewError("Routine runtime budget exhausted", "BUDGET_EXHAUSTED", "timeout"));
            }, routine.budget.maxRuntimeMs);
          });
          const rawResult = await Promise.race([execution, timeoutPromise]);
          if (controller.signal.aborted) {
            throw new CrewError("Routine runtime budget exhausted", "BUDGET_EXHAUSTED", "timeout");
          }
          const result = executionResult(rawResult);
          const tokens = result.modelTokens ?? 0;
          if (!Number.isSafeInteger(tokens) || tokens < 0) {
            throw new ValidationError("modelTokens must be a non-negative integer");
          }
          totalTokens += tokens;
          if (routine.budget.maxModelTokens !== undefined && totalTokens > routine.budget.maxModelTokens) {
            throw new CrewError("Model token budget exhausted", "BUDGET_EXHAUSTED", "policy");
          }
          const completedAt = now();
          return await this.mutate((state) => {
            const stored = this.requireInvocation(state, invocation.id);
            stored.status = "COMPLETED";
            stored.modelTokens = totalTokens;
            stored.updatedAt = completedAt;
            stored.completedAt = completedAt;
            if (result.value !== undefined) {
              stored.result = clone(result.value);
            }
            delete stored.error;
            this.appendReceipt(state, stored, "COMPLETED", attempt);
            return clone(stored);
          });
        } catch (error) {
          lastError = error;
          if ((error instanceof CrewError && error.code === "BUDGET_EXHAUSTED") || attempt > routine.budget.maxRetries) {
            break;
          }
        } finally {
          if (timeout !== undefined) {
            clearTimeout(timeout);
          }
        }
      }
      return await this.failInvocation(current, lastError, totalTokens);
    } catch (error) {
      return this.failInvocation(current, error, totalTokens);
    } finally {
      release();
    }
  }

  private async failInvocation(invocation: RoutineInvocation, error: unknown, modelTokens = invocation.modelTokens): Promise<RoutineInvocation> {
    const message = error instanceof Error ? error.message : String(error);
    return this.mutate((state) => {
      const stored = this.requireInvocation(state, invocation.id);
      if (stored.status !== "RUNNING") {
        return clone(stored);
      }
      const timestamp = now();
      stored.status = "FAILED";
      stored.error = message;
      stored.modelTokens = modelTokens;
      stored.updatedAt = timestamp;
      stored.completedAt = timestamp;
      this.appendReceipt(state, stored, "FAILED", stored.attempts, message);
      return clone(stored);
    });
  }

  private async acquireWorker(routineId: string, limit: number): Promise<() => void> {
    const running = this.running.get(routineId) ?? 0;
    if (running < limit) {
      this.running.set(routineId, running + 1);
      let released = false;
      return () => {
        if (!released) {
          released = true;
          this.releaseWorker(routineId);
        }
      };
    }
    return new Promise<() => void>((resolveGrant) => {
      this.waiters.push({
        routineId,
        limit,
        grant: () => resolveGrant(() => this.releaseWorker(routineId)),
      });
    });
  }

  private releaseWorker(routineId: string): void {
    const running = this.running.get(routineId) ?? 0;
    this.running.set(routineId, Math.max(0, running - 1));
    const index = this.waiters.findIndex((waiter) => waiter.routineId === routineId && (this.running.get(routineId) ?? 0) < waiter.limit);
    if (index >= 0) {
      const [waiter] = this.waiters.splice(index, 1);
      if (waiter !== undefined) {
        this.running.set(routineId, (this.running.get(routineId) ?? 0) + 1);
        waiter.grant();
      }
    }
  }

  private appendReceipt(
    state: RoutineState,
    invocation: RoutineInvocation,
    type: RoutineEventReceipt["type"],
    attempt?: number,
    detail?: string,
  ): void {
    const key = `${invocation.id}:${type}:${attempt ?? 0}`;
    if (state.receipts.some((receipt) => receipt.key === key)) {
      return;
    }
    state.receipts.push({
      schemaVersion: CONTRACT_VERSION,
      id: newId("receipt"),
      key,
      routineId: invocation.routineId,
      invocationId: invocation.id,
      type,
      ...(attempt === undefined ? {} : { attempt }),
      ...(detail === undefined ? {} : { detail }),
      createdAt: now(),
    });
  }

  private requireRoutine(state: RoutineState, id: string): Routine {
    const routine = state.routines.find((candidate) => candidate.id === id);
    if (routine === undefined) {
      throw new ValidationError(`Unknown routine ${id}`);
    }
    return routine;
  }

  private requireInvocation(state: RoutineState, id: string): RoutineInvocation {
    const invocation = state.invocations.find((candidate) => candidate.id === id);
    if (invocation === undefined) {
      throw new ValidationError(`Unknown invocation ${id}`);
    }
    return invocation;
  }

  private checkRevision(routine: Routine, expectedRevision: number): void {
    if (routine.revision !== expectedRevision) {
      throw new ConflictError(`Routine revision ${expectedRevision} is stale; current revision is ${routine.revision}`);
    }
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      const contents = await readFile(this.filePath, "utf8");
      this.state = JSON.parse(contents) as RoutineState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    this.loaded = true;
  }

  private async mutate<T>(mutation: (state: RoutineState) => T | Promise<T>): Promise<T> {
    const operation = this.writeQueue.then(async () => {
      await this.load();
      const snapshot = clone(this.state);
      try {
        const result = await mutation(this.state);
        await this.persist();
        return clone(result);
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
