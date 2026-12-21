import type {
  Approval,
  CompletionReport,
  SteeringEvent,
  Task,
  RepositoryScope,
  WorkerSnapshot,
} from "./contracts.js";
import {
  type ApprovalFilter,
  type CreateTaskCommand,
  type CrewControl,
  type CrewControlEvent,
  type DecideApprovalCommand,
  type SteerTaskCommand,
  type TaskDetails,
} from "./control-api.js";
import { Coordinator } from "./coordinator.js";
import { PolicyError } from "./errors.js";
import { newId, now } from "./ids.js";
import type { SteeringService } from "./steering.js";

export interface CoordinatorControlOptions {
  repositories?: readonly RepositoryScope[];
}

export class CoordinatorControl implements CrewControl {
  private readonly listeners = new Set<(event: CrewControlEvent) => void>();
  private readonly repositories: readonly RepositoryScope[];

  constructor(
    private readonly coordinator: Coordinator,
    private readonly steering?: SteeringService,
    options: CoordinatorControlOptions = {},
  ) {
    this.repositories = options.repositories ?? [];
    this.coordinator.subscribeToWorkers((event) => this.publish(event));
  }

  listRepositories(): readonly RepositoryScope[] {
    return this.repositories.map((repository) => ({
      ...repository,
      writablePaths: [...repository.writablePaths],
    }));
  }

  async createTask(command: CreateTaskCommand): Promise<Task> {
    const repository = this.repositories.find((candidate) => candidate.id === command.repository.id);
    if (!repository) {
      throw new PolicyError(`Repository ${command.repository.id} is not explicitly allowed`);
    }
    const existing = this.coordinator.store.getTaskByIntakeKey(command.idempotencyKey);
    const task = this.coordinator.createTask({
      intakeKey: command.idempotencyKey,
      origin: command.origin,
      repository,
      objective: command.objective,
      ...(command.correlationId === undefined ? {} : { correlationId: command.correlationId }),
    });
    if (!existing) {
      this.publish({
        type: "task.created",
        taskId: task.id,
        data: { task },
        at: task.createdAt,
      });
    }
    return task;
  }

  async listTasks(): Promise<readonly Task[]> {
    return this.coordinator.listTasks();
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.coordinator.getTask(taskId);
  }

  async getTaskDetails(taskId: string): Promise<TaskDetails | undefined> {
    const task = this.coordinator.getTask(taskId);
    if (!task) return undefined;
    const completionReport = this.coordinator.getCompletionReport(taskId);
    return {
      task,
      transitions: this.coordinator.store.getTransitions(taskId),
      steering: this.coordinator.store.listSteeringEvents(taskId),
      approvals: this.coordinator.store.listApprovals(taskId),
      evidence: this.coordinator.store.listEvidence(taskId),
      workers: this.coordinator.listWorkers(taskId),
      ...(completionReport ? { completionReport } : {}),
    };
  }

  async listWorkers(): Promise<readonly WorkerSnapshot[]> {
    return this.coordinator.listWorkers();
  }

  async steerTask(command: SteerTaskCommand): Promise<SteeringEvent> {
    const existing = this.coordinator.store.getSteeringEvent(command.taskId, command.clientKey);
    const input = {
      taskId: command.taskId,
      clientKey: command.clientKey,
      intent: command.intent,
      actor: command.actor,
      instruction: command.instruction,
    };
    const steering = this.steering
      ? await this.steering.steer(input)
      : this.coordinator.steer(input);
    if (!existing) {
      this.publish({
        type: "steering.received",
        taskId: steering.taskId,
        data: { steering },
        at: steering.receivedAt,
      });
    }
    return steering;
  }

  async listApprovals(filter: ApprovalFilter): Promise<readonly Approval[]> {
    return this.coordinator.listTasks()
      .flatMap((task) => this.coordinator.store.listApprovals(task.id))
      .filter((approval) =>
        (filter.taskId === undefined || approval.taskId === filter.taskId)
        && (filter.status === undefined || approval.status === filter.status)
      )
      .sort((left, right) => left.requestedAt.localeCompare(right.requestedAt) || left.id.localeCompare(right.id));
  }

  async decideApproval(command: DecideApprovalCommand): Promise<Approval | undefined> {
    if (command.origin === "voice") {
      throw new PolicyError("Voice credentials cannot authorize approval decisions");
    }
    if (!this.coordinator.store.getApproval(command.approvalId)) {
      return undefined;
    }
    const approval = this.coordinator.decideApproval({
      approvalId: command.approvalId,
      decision: command.decision,
      actor: command.actor,
      ...(command.note === undefined ? {} : { reason: command.note }),
    });
    this.publish({
      type: "approval.decided",
      taskId: approval.taskId,
      data: { approval },
      at: approval.decidedAt ?? now(),
    });
    return approval;
  }

  async getCompletionReport(taskId: string): Promise<CompletionReport | undefined> {
    return this.coordinator.getCompletionReport(taskId);
  }

  subscribe(listener: (event: CrewControlEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  publishTaskUpdated(task: Task, type = "execution.updated"): void {
    this.publish({ type, taskId: task.id, data: { task }, at: task.updatedAt });
  }

  private publish(event: CrewControlEvent): void {
    const published: CrewControlEvent = { ...event, id: newId("evt"), at: event.at ?? now() };
    for (const listener of [...this.listeners]) {
      try {
        listener(published);
      } catch {
        // Subscriber failures must not turn committed coordinator mutations into failed requests.
      }
    }
  }
}
