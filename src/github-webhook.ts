import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { CONTRACT_VERSION, type Routine } from "./contracts.js";
import { CrewError, ValidationError } from "./errors.js";
import { newId, now, stableHash } from "./ids.js";
import type { RoutineExecutor, RoutineInvocation, RoutineStore } from "./routines.js";

export type GithubEventName = "issues" | "check_run" | "check_suite" | "pull_request_review";

export interface GithubWebhookRequest {
  rawBody: string | Buffer | Uint8Array;
  signature: string;
  deliveryId: string;
  event: GithubEventName;
}

export interface GithubEligibilityContext {
  deliveryId: string;
  event: GithubEventName;
  payload: Record<string, unknown>;
}

export interface GithubDeliveryReceipt {
  schemaVersion: typeof CONTRACT_VERSION;
  id: string;
  deliveryId: string;
  event: GithubEventName;
  payloadHash: string;
  eligibleRoutineIds: string[];
  invocationIds: string[];
  status: "RECEIVED" | "PROCESSED" | "NO_MATCH" | "FAILED";
  receivedAt: string;
  completedAt?: string;
  error?: string;
}

export interface GithubWebhookResult {
  deliveryId: string;
  status: GithubDeliveryReceipt["status"] | "DUPLICATE";
  eligibleRoutineIds: string[];
  invocations: RoutineInvocation[];
}

export interface GithubWebhookOptions {
  secret: string | Buffer;
  routines: RoutineStore;
  receiptsPath?: string;
  executor?: RoutineExecutor;
  eligibility?: (routine: Readonly<Routine>, context: GithubEligibilityContext) => boolean;
}

interface DeliveryState {
  deliveries: GithubDeliveryReceipt[];
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new ValidationError("GitHub webhook payload must be a JSON object");
  }
  return payload as Record<string, unknown>;
}

function stringAt(value: unknown, path: string[]): unknown {
  let current = value;
  for (const part of path) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function labels(payload: Record<string, unknown>): string[] {
  const candidates = [payload.labels, stringAt(payload, ["issue", "labels"]), stringAt(payload, ["pull_request", "labels"])];
  return candidates.flatMap((candidate) => Array.isArray(candidate)
    ? candidate.flatMap((label) => {
        if (typeof label === "string") {
          return [label];
        }
        if (typeof label === "object" && label !== null && typeof (label as Record<string, unknown>).name === "string") {
          return [(label as Record<string, unknown>).name as string];
        }
        return [];
      })
    : []);
}

export function verifyGithubSignature(secret: string | Buffer, rawBody: string | Buffer | Uint8Array, signature: string): void {
  const match = /^sha256=([a-fA-F0-9]{64})$/.exec(signature);
  if (match?.[1] === undefined) {
    throw new CrewError("Invalid GitHub webhook signature", "INVALID_SIGNATURE", "authentication");
  }
  const expected = createHmac("sha256", secret).update(rawBody).digest();
  const supplied = Buffer.from(match[1], "hex");
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new CrewError("Invalid GitHub webhook signature", "INVALID_SIGNATURE", "authentication");
  }
}

export function evaluateGithubEligibility(
  routine: Readonly<Routine>,
  context: GithubEligibilityContext,
  custom?: GithubWebhookOptions["eligibility"],
): boolean {
  if (routine.state !== "ACTIVE" || routine.trigger.type === "manual") {
    return false;
  }
  const expectedEvents: GithubEventName[] = routine.trigger.type === "github_issue"
    ? ["issues"]
    : routine.trigger.type === "github_check"
      ? ["check_run", "check_suite"]
      : ["pull_request_review"];
  if (!expectedEvents.includes(context.event)) {
    return false;
  }
  const repository = stringAt(context.payload, ["repository", "full_name"]);
  if (routine.trigger.repository !== undefined && repository !== routine.trigger.repository) {
    return false;
  }
  if (routine.trigger.actions !== undefined && !routine.trigger.actions.includes(String(context.payload.action))) {
    return false;
  }

  for (const condition of routine.eligibility) {
    if (condition === "true") {
      continue;
    }
    if (condition === "false") {
      return false;
    }
    const separator = condition.indexOf(":");
    if (separator <= 0) {
      return false;
    }
    const kind = condition.slice(0, separator);
    const expected = condition.slice(separator + 1);
    let actual: unknown;
    switch (kind) {
      case "repo":
      case "repository":
        actual = repository;
        break;
      case "action":
        actual = context.payload.action;
        break;
      case "event":
        actual = context.event;
        break;
      case "sender":
        actual = stringAt(context.payload, ["sender", "login"]);
        break;
      case "label":
        if (!labels(context.payload).includes(expected)) {
          return false;
        }
        continue;
      case "field": {
        const assignment = expected.indexOf("=");
        if (assignment <= 0) {
          return false;
        }
        const path = expected.slice(0, assignment).split(".");
        actual = stringAt(context.payload, path);
        if (actual !== expected.slice(assignment + 1)) {
          return false;
        }
        continue;
      }
      default:
        return false;
    }
    if (actual !== expected) {
      return false;
    }
  }
  return custom?.(routine, context) ?? true;
}

export class GithubWebhookHandler {
  readonly receiptsPath: string;
  private readonly secret: string | Buffer;
  private readonly routines: RoutineStore;
  private readonly executor: RoutineExecutor | undefined;
  private readonly eligibility: GithubWebhookOptions["eligibility"];
  private readonly active = new Map<string, Promise<GithubWebhookResult>>();
  private state: DeliveryState = { deliveries: [] };
  private loaded = false;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(options: GithubWebhookOptions) {
    this.secret = options.secret;
    this.routines = options.routines;
    this.receiptsPath = resolve(options.receiptsPath ?? `${options.routines.filePath}.github-deliveries.json`);
    this.executor = options.executor;
    this.eligibility = options.eligibility;
  }

  async handle(request: GithubWebhookRequest, executor?: RoutineExecutor): Promise<GithubWebhookResult> {
    if (request.deliveryId.trim().length === 0) {
      throw new ValidationError("deliveryId is required");
    }
    verifyGithubSignature(this.secret, request.rawBody, request.signature);
    const existingActive = this.active.get(request.deliveryId);
    if (existingActive !== undefined) {
      return existingActive;
    }

    const promise = this.process(request, executor);
    this.active.set(request.deliveryId, promise);
    try {
      return await promise;
    } finally {
      this.active.delete(request.deliveryId);
    }
  }

  async getDelivery(deliveryId: string): Promise<GithubDeliveryReceipt | undefined> {
    await this.load();
    const delivery = this.state.deliveries.find((candidate) => candidate.deliveryId === deliveryId);
    return delivery === undefined ? undefined : clone(delivery);
  }

  private async process(request: GithubWebhookRequest, executor?: RoutineExecutor): Promise<GithubWebhookResult> {
    const duplicate = await this.mutate((state) => {
      const existing = state.deliveries.find((candidate) => candidate.deliveryId === request.deliveryId);
      return existing === undefined ? undefined : clone(existing);
    });
    if (duplicate !== undefined) {
      return {
        deliveryId: request.deliveryId,
        status: "DUPLICATE",
        eligibleRoutineIds: duplicate.eligibleRoutineIds,
        invocations: await this.invocations(duplicate.invocationIds),
      };
    }

    const payload = payloadRecord(JSON.parse(Buffer.from(request.rawBody).toString("utf8")));
    const context: GithubEligibilityContext = { deliveryId: request.deliveryId, event: request.event, payload };
    const routines = await this.routines.listRoutines();
    const eligible = routines.filter((routine) => evaluateGithubEligibility(routine, context, this.eligibility));
    const selectedExecutor = executor ?? this.executor;

    let receipt: GithubDeliveryReceipt;
    try {
      receipt = await this.mutate((state) => {
        const raced = state.deliveries.find((candidate) => candidate.deliveryId === request.deliveryId);
        if (raced !== undefined) {
          return clone(raced);
        }
        const created: GithubDeliveryReceipt = {
          schemaVersion: CONTRACT_VERSION,
          id: newId("github_delivery"),
          deliveryId: request.deliveryId,
          event: request.event,
          payloadHash: stableHash(request.rawBody),
          eligibleRoutineIds: eligible.map((routine) => routine.id),
          invocationIds: [],
          status: eligible.length === 0 ? "NO_MATCH" : "RECEIVED",
          receivedAt: now(),
          ...(eligible.length === 0 ? { completedAt: now() } : {}),
        };
        state.deliveries.push(created);
        return clone(created);
      });
    } catch (error) {
      throw error;
    }
    if (receipt.invocationIds.length > 0 || receipt.status !== "RECEIVED") {
      return {
        deliveryId: request.deliveryId,
        status: receipt.status === "NO_MATCH" ? "NO_MATCH" : "DUPLICATE",
        eligibleRoutineIds: receipt.eligibleRoutineIds,
        invocations: await this.invocations(receipt.invocationIds),
      };
    }

    try {
      const invocations: RoutineInvocation[] = [];
      for (const routine of eligible) {
        invocations.push(await this.routines.invokeFromGithub(routine.id, {
          deliveryId: request.deliveryId,
          input: { event: request.event, payload },
          ...(selectedExecutor === undefined ? {} : { executor: selectedExecutor }),
        }));
      }
      const status = invocations.some((invocation) => invocation.status === "FAILED") ? "FAILED" : "PROCESSED";
      await this.mutate((state) => {
        const stored = state.deliveries.find((candidate) => candidate.deliveryId === request.deliveryId);
        if (stored === undefined) {
          throw new ValidationError("GitHub delivery receipt disappeared");
        }
        stored.invocationIds = invocations.map((invocation) => invocation.id);
        stored.status = status;
        stored.completedAt = now();
      });
      return { deliveryId: request.deliveryId, status, eligibleRoutineIds: receipt.eligibleRoutineIds, invocations };
    } catch (error) {
      await this.mutate((state) => {
        const stored = state.deliveries.find((candidate) => candidate.deliveryId === request.deliveryId);
        if (stored !== undefined) {
          stored.status = "FAILED";
          stored.error = error instanceof Error ? error.message : String(error);
          stored.completedAt = now();
        }
      });
      throw error;
    }
  }

  private async invocations(ids: string[]): Promise<RoutineInvocation[]> {
    const result: RoutineInvocation[] = [];
    for (const id of ids) {
      const invocation = await this.routines.getInvocation(id);
      if (invocation !== undefined) {
        result.push(invocation);
      }
    }
    return result;
  }

  private async load(): Promise<void> {
    if (this.loaded) {
      return;
    }
    try {
      this.state = JSON.parse(await readFile(this.receiptsPath, "utf8")) as DeliveryState;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    this.loaded = true;
  }

  private async mutate<T>(mutation: (state: DeliveryState) => T | Promise<T>): Promise<T> {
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
    await mkdir(dirname(this.receiptsPath), { recursive: true });
    const temporary = `${this.receiptsPath}.${process.pid}.${newId("tmp")}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
    await rename(temporary, this.receiptsPath);
  }
}

export { GithubWebhookHandler as GitHubWebhookHandler };
