import assert from "node:assert/strict";
import test from "node:test";
import { TASK_STATES, type TaskState } from "../src/contracts.js";
import { ValidationError } from "../src/errors.js";
import {
  LEGAL_TRANSITIONS,
  assertTaskTransition,
  canResume,
  canTransition,
  isTerminalState,
  legalTransitions,
} from "../src/state-machine.js";

const REQUIRED_TRANSITIONS: Partial<Record<TaskState, TaskState[]>> = {
  INTAKE: ["SPECIFYING"],
  SPECIFYING: ["AWAITING_SPEC_APPROVAL", "AWAITING_HUMAN", "BLOCKED"],
  AWAITING_SPEC_APPROVAL: ["SPECIFYING", "READY", "BLOCKED"],
  READY: ["BASELINING", "AWAITING_HUMAN", "BLOCKED"],
  BASELINING: ["RUNNING", "AWAITING_HUMAN", "BLOCKED"],
  RUNNING: ["VERIFYING", "AWAITING_HUMAN", "BLOCKED"],
  VERIFYING: ["RUNNING", "INDEPENDENT_REVIEW", "AWAITING_HUMAN", "BLOCKED"],
  INDEPENDENT_REVIEW: ["RUNNING", "COMPLETED", "AWAITING_HUMAN", "BLOCKED"],
  AWAITING_HUMAN: ["BLOCKED"],
};

test("all 13 states have an exhaustive transition entry", () => {
  assert.equal(TASK_STATES.length, 13);
  assert.deepEqual(Object.keys(LEGAL_TRANSITIONS).sort(), [...TASK_STATES].sort());
  for (const state of TASK_STATES) {
    assert.equal(legalTransitions(state), LEGAL_TRANSITIONS[state]);
  }
});

test("only required transitions and nonterminal failure/cancellation are legal", () => {
  for (const from of TASK_STATES) {
    const terminal = isTerminalState(from);
    for (const to of TASK_STATES) {
      const required = REQUIRED_TRANSITIONS[from]?.includes(to) ?? false;
      const failureOrCancellation = !terminal && (to === "FAILED" || to === "CANCELLED");
      assert.equal(canTransition(from, to), required || failureOrCancellation, `${from} -> ${to}`);
    }
  }
});

test("terminal states have no outgoing transitions", () => {
  for (const state of ["COMPLETED", "FAILED", "CANCELLED"] as const) {
    assert.deepEqual(legalTransitions(state), []);
  }
});

test("waiting states resume only to their captured resumable state", () => {
  const waiting = { state: "AWAITING_HUMAN", resumeState: "RUNNING" } as const;
  assert.equal(canResume(waiting, "RUNNING"), true);
  assert.equal(canResume(waiting, "VERIFYING"), false);
  assert.doesNotThrow(() => assertTaskTransition(waiting, "RUNNING"));
  assert.throws(() => assertTaskTransition(waiting, "VERIFYING"), ValidationError);

  const blocked = { state: "BLOCKED", resumeState: "READY" } as const;
  assert.equal(canResume(blocked, "READY"), true);
  assert.equal(canResume(blocked, "BASELINING"), false);
});
