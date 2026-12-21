import { TASK_STATES, type Task, type TaskState, type TerminalTaskState } from "./contracts.js";
import { ValidationError } from "./errors.js";

const NONTERMINAL_STATES: readonly TaskState[] = TASK_STATES.filter(
  (state) => state !== "COMPLETED" && state !== "FAILED" && state !== "CANCELLED",
);

const BASE_TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  INTAKE: ["SPECIFYING"],
  SPECIFYING: ["AWAITING_SPEC_APPROVAL", "AWAITING_HUMAN", "BLOCKED"],
  AWAITING_SPEC_APPROVAL: ["SPECIFYING", "READY", "BLOCKED"],
  READY: ["BASELINING", "AWAITING_HUMAN", "BLOCKED"],
  BASELINING: ["RUNNING", "AWAITING_HUMAN", "BLOCKED"],
  RUNNING: ["VERIFYING", "AWAITING_HUMAN", "BLOCKED"],
  VERIFYING: ["RUNNING", "INDEPENDENT_REVIEW", "AWAITING_HUMAN", "BLOCKED"],
  INDEPENDENT_REVIEW: ["RUNNING", "COMPLETED", "AWAITING_HUMAN", "BLOCKED"],
  AWAITING_HUMAN: ["BLOCKED"],
  BLOCKED: [],
  COMPLETED: [],
  FAILED: [],
  CANCELLED: [],
};

export const LEGAL_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = Object.freeze(
  Object.fromEntries(
    TASK_STATES.map((state) => [
      state,
      Object.freeze([
        ...BASE_TRANSITIONS[state],
        ...(NONTERMINAL_STATES.includes(state) ? (["FAILED", "CANCELLED"] as const) : []),
      ]),
    ]),
  ) as Record<TaskState, readonly TaskState[]>,
);

export type ResumableTaskState = NonNullable<Task["resumeState"]>;

export function isTerminalState(state: TaskState): state is TerminalTaskState {
  return state === "COMPLETED" || state === "FAILED" || state === "CANCELLED";
}

export function isResumableState(state: TaskState): state is ResumableTaskState {
  return state !== "AWAITING_HUMAN" && state !== "BLOCKED" && !isTerminalState(state);
}

export function legalTransitions(state: TaskState): readonly TaskState[] {
  return LEGAL_TRANSITIONS[state];
}

export function canTransition(fromState: TaskState, toState: TaskState): boolean {
  return LEGAL_TRANSITIONS[fromState].includes(toState);
}

export function canResume(task: Pick<Task, "state" | "resumeState">, toState: TaskState): boolean {
  return (
    (task.state === "AWAITING_HUMAN" || task.state === "BLOCKED") &&
    task.resumeState === toState &&
    isResumableState(toState)
  );
}

export function assertTransition(fromState: TaskState, toState: TaskState): void {
  if (!canTransition(fromState, toState)) {
    throw new ValidationError(`Illegal task transition from ${fromState} to ${toState}`);
  }
}

export function assertTaskTransition(task: Pick<Task, "state" | "resumeState">, toState: TaskState): void {
  if (!canTransition(task.state, toState) && !canResume(task, toState)) {
    const resumeHint = task.resumeState ? ` (resume state: ${task.resumeState})` : "";
    throw new ValidationError(`Illegal task transition from ${task.state} to ${toState}${resumeHint}`);
  }
}
