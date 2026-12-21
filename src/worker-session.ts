export type WorkerContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; uri: string; mimeType?: string; text?: string };

export type WorkerTurnStatus = "COMPLETED" | "CANCELLED" | "FAILED";

export interface WorkerTurnResult {
  operationId: string;
  status: WorkerTurnStatus;
  stopReason?: string;
}

export type WorkerSteeringOutcome = "injected" | "promptRequired" | "noRunningTurn";

export interface WorkerSteeringResult {
  operationId: string;
  status: "INJECTED" | "DEFERRED" | "PROMPTED";
  outcome?: WorkerSteeringOutcome;
  reason?: "unsupported" | "mid_tool" | "promptRequired" | "noRunningTurn";
  turn?: WorkerTurnResult;
}

export interface WorkerOperationOptions {
  operationId?: string;
}

export type WorkerOperationEvent = {
  type: "operation";
  sessionId: string;
  operationId: string;
  kind: "prompt" | "steer" | "cancel" | "close";
  status: "QUEUED" | "SUBMITTED" | "COMPLETED" | "CANCELLED" | "FAILED" | "DEFERRED" | "INJECTED" | "PROMPTED";
  at: string;
  detail?: string;
};

export type WorkerUpdateEvent = {
  type: "update";
  sessionId: string;
  update: Record<string, unknown>;
  at: string;
  operationId?: string;
};

export type WorkerPermissionEvent = {
  type: "permission";
  sessionId: string;
  operationId: string;
  request: Record<string, unknown>;
  at: string;
};

export type WorkerSessionEvent = WorkerOperationEvent | WorkerUpdateEvent | WorkerPermissionEvent;
export type WorkerSessionListener = (event: WorkerSessionEvent) => void;

/** The session surface needed by coordinators and workers. */
export interface WorkerSession {
  readonly sessionId: string;
  prompt(content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerTurnResult>;
  steer(content: readonly WorkerContentBlock[], options?: WorkerOperationOptions): Promise<WorkerSteeringResult>;
  cancel(options?: WorkerOperationOptions): Promise<void>;
  close(): Promise<void>;
  subscribe(listener: WorkerSessionListener): () => void;
}
