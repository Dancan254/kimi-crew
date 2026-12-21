import type { SteeringEvent } from "./contracts.js";
import type { SteerInput } from "./coordinator.js";
import { Coordinator } from "./coordinator.js";
import { ConflictError, CrewError } from "./errors.js";
import { now } from "./ids.js";
import type { WorkerSession, WorkerSteeringResult, WorkerTurnResult } from "./worker-session.js";

export interface WorkerSessionLookup {
  get(taskId: string): WorkerSession | undefined;
}

export class ActiveWorkerSessionRegistry implements WorkerSessionLookup {
  private readonly sessions = new Map<string, WorkerSession>();

  get(taskId: string): WorkerSession | undefined {
    return this.sessions.get(taskId);
  }

  register(taskId: string, session: WorkerSession): () => void {
    this.sessions.set(taskId, session);
    return () => {
      if (this.sessions.get(taskId) === session) this.sessions.delete(taskId);
    };
  }
}

export class SteeringService {
  constructor(
    private readonly coordinator: Coordinator,
    private readonly sessions: WorkerSessionLookup,
  ) {}

  async steer(input: SteerInput): Promise<SteeringEvent> {
    const existing = this.coordinator.store.getSteeringEvent(input.taskId, input.clientKey);
    if (existing) {
      if (
        existing.intent !== input.intent
        || existing.instruction !== (input.instruction ?? "")
        || existing.actor !== input.actor
      ) {
        throw new ConflictError(`Steering client key ${input.clientKey} was reused with different input`);
      }
      return existing;
    }
    const session = this.sessions.get(input.taskId);

    if (input.intent === "cancel" && session) {
      try {
        await session.cancel({ operationId: `cancel:${input.clientKey}` });
      } catch (error) {
        throw new CrewError(
          `Native cancellation failed; task was not locally cancelled: ${errorMessage(error)}`,
          "STEERING_CANCEL_FAILED",
          "transport",
        );
      }
      return this.coordinator.steer(input);
    }

    let event = this.coordinator.steer(input);
    if (input.intent === "status" || event.status === "SKIPPED" || event.status === "OBSERVED") {
      return event;
    }
    if (!session) {
      return event.status === "DEFERRED"
        ? event
        : this.update(event, "DEFERRED", "No active worker session");
    }
    if (input.intent === "queue") {
      return this.queue(event, session);
    }
    if (input.intent !== "steer") return event;
    if (event.status === "ACCEPTED") {
      event = this.update(event, "RECEIVED", "Steering receipt persisted");
    }
    return this.nativeSteer(event, session);
  }

  timeline(taskId: string): SteeringEvent[] {
    return this.coordinator.store.listSteeringEvents(taskId);
  }

  private async nativeSteer(event: SteeringEvent, session: WorkerSession): Promise<SteeringEvent> {
    let current = event;
    let observationTimer: NodeJS.Timeout | undefined;
    let unsubscribe = () => {};
    const clear = () => {
      if (observationTimer) clearTimeout(observationTimer);
      observationTimer = undefined;
      unsubscribe();
    };
    unsubscribe = session.subscribe((sessionEvent) => {
      if (sessionEvent.operationId !== event.id) return;
      if (sessionEvent.type === "update") {
        if (current.status === "RECEIVED") {
          current = this.update(current, "SUBMITTED", "Native steering request sent");
        }
        current = this.update(current, "OBSERVED", "Native session update observed the steering operation");
        clear();
      } else if (
        sessionEvent.type === "operation"
        && sessionEvent.kind === "steer"
        && sessionEvent.status === "DEFERRED"
      ) {
        current = this.update(current, "DEFERRED", sessionEvent.detail ?? "Native steering deferred");
        clear();
      }
    });
    let keepListening = false;
    try {
      let pending: Promise<WorkerSteeringResult>;
      try {
        pending = session.steer([{ type: "text", text: event.instruction }], { operationId: event.id });
      } catch (error) {
        current = this.update(current, "SUBMITTED", "Native steering attempted");
        throw error;
      }
      if (current.status === "RECEIVED") {
        current = this.update(current, "SUBMITTED", "Native steering request sent");
      }
      const result = await pending;
      const applied = this.applySteeringResult(current, result);
      keepListening = applied.status === "ACCEPTED";
      if (keepListening) {
        observationTimer = setTimeout(clear, 60_000);
        observationTimer.unref();
      }
      return applied;
    } catch (error) {
      return this.update(current, "FAILED", errorMessage(error));
    } finally {
      if (!keepListening) clear();
    }
  }

  private async queue(event: SteeringEvent, session: WorkerSession): Promise<SteeringEvent> {
    let current = event;
    const unsubscribe = session.subscribe((sessionEvent) => {
      if (sessionEvent.type === "update" && sessionEvent.operationId === event.id) {
        if (current.status === "RECEIVED" || current.status === "DEFERRED") {
          current = this.update(current, "SUBMITTED", "Queued prompt submitted");
        }
        current = this.update(current, "OBSERVED", "Queued prompt produced a native update");
      }
    });
    try {
      let pending: Promise<WorkerTurnResult>;
      try {
        pending = session.prompt([{ type: "text", text: event.instruction }], { operationId: event.id });
      } catch (error) {
        current = this.update(current, "SUBMITTED", "Queued prompt attempted");
        throw error;
      }
      current = this.update(current, "SUBMITTED", "Queued prompt submitted");
      const result = await pending;
      if (current.status === "OBSERVED") return current;
      if (result.status === "COMPLETED") {
        return this.update(current, "OBSERVED", "Queued prompt completed natively");
      }
      return this.update(
        current,
        result.status === "CANCELLED" ? "DEFERRED" : "FAILED",
        `Queued prompt ended ${result.status}`,
      );
    } catch (error) {
      return this.update(current, "FAILED", errorMessage(error));
    } finally {
      unsubscribe();
    }
  }

  private applySteeringResult(current: SteeringEvent, result: WorkerSteeringResult): SteeringEvent {
    if (result.operationId !== current.id) {
      return this.update(current, "FAILED", "Native steering returned a mismatched operationId");
    }
    if (current.status === "OBSERVED") return current;
    if (result.status === "INJECTED") {
      return this.update(current, "ACCEPTED", "Native steering injected");
    }
    if (result.status === "DEFERRED") {
      return this.update(current, "DEFERRED", result.reason ?? "Native steering deferred");
    }
    if (result.status === "PROMPTED" && result.outcome === "promptRequired" && !result.turn) {
      return this.update(current, "ACCEPTED", "Generation stopped; correction continued in the same Kimi session");
    }
    if (result.turn?.status === "COMPLETED") {
      return this.update(current, "OBSERVED", "Steering fallback prompt completed natively");
    }
    if (result.turn?.status === "CANCELLED") {
      return this.update(current, "DEFERRED", "Steering fallback prompt was cancelled");
    }
    return this.update(current, "FAILED", "Steering fallback prompt failed");
  }

  private update(event: SteeringEvent, status: SteeringEvent["status"], detail: string): SteeringEvent {
    if (event.status === status && event.detail === detail) return event;
    if (status === "OBSERVED" && event.status === "SUBMITTED") {
      event = this.update(event, "ACCEPTED", detail);
    }
    const at = now();
    const next: SteeringEvent = { ...event, status, detail };
    if (status === "RECEIVED") {
      delete next.submittedAt;
      delete next.acceptedAt;
      delete next.observedAt;
    }
    if (status === "SUBMITTED") next.submittedAt = at;
    if (status === "ACCEPTED" || status === "OBSERVED") next.acceptedAt ??= at;
    if (status === "OBSERVED") next.observedAt = at;
    return this.coordinator.store.updateSteeringEvent(next, {
      action: `steering.${status.toLowerCase()}`,
      actor: event.actor,
      reason: detail,
      at,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
