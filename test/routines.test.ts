import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { ConflictError, PolicyError } from "../src/errors.js";
import { RoutineStore, type RoutineDefinition } from "../src/routines.js";

function definition(overrides: Partial<RoutineDefinition> = {}): RoutineDefinition {
  return {
    name: "nightly-verification",
    trigger: { type: "manual" },
    eligibility: [],
    workflow: "verify",
    state: "ACTIVE",
    budget: { maxWorkers: 1, maxRuntimeMs: 250, maxRetries: 1, maxModelTokens: 100 },
    failureBehavior: "FAIL",
    approvalRequirements: [],
    ...overrides,
  };
}

async function fixture(t: import("node:test").TestContext): Promise<{ filePath: string; store: RoutineStore }> {
  const directory = await mkdtemp(join(tmpdir(), "kimi-routines-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const filePath = join(directory, "routines.json");
  return { filePath, store: new RoutineStore(filePath) };
}

test("manual invocation is durable and duplicate keys have no side effects", async (t) => {
  const { filePath, store } = await fixture(t);
  const routine = await store.createRoutine(definition());
  let calls = 0;
  const first = await store.invokeManual(routine.id, {
    idempotencyKey: "request-1",
    input: { branch: "main" },
    executor: () => {
      calls += 1;
      return { value: { verified: true }, modelTokens: 12 };
    },
  });
  const receiptCount = (await store.listReceipts(first.id)).length;

  const duplicate = await store.invokeManual(routine.id, {
    idempotencyKey: "request-1",
    input: { branch: "main" },
    executor: () => {
      calls += 1;
    },
  });
  assert.equal(duplicate.id, first.id);
  assert.equal(duplicate.status, "COMPLETED");
  assert.equal(calls, 1);
  assert.equal((await store.listReceipts(first.id)).length, receiptCount);

  const restarted = new RoutineStore(filePath);
  const afterRestart = await restarted.invokeManual(routine.id, {
    idempotencyKey: "request-1",
    input: { branch: "main" },
  });
  assert.equal(afterRestart.id, first.id);
  assert.deepEqual(afterRestart.result, { verified: true });
  assert.equal(calls, 1);

  await assert.rejects(
    restarted.invokeManual(routine.id, { idempotencyKey: "request-1", input: { branch: "other" } }),
    ConflictError,
  );
  assert.equal(calls, 1);
});

test("paused routines reject new work and resume with revision fencing", async (t) => {
  const { store } = await fixture(t);
  const routine = await store.createRoutine(definition());
  const paused = await store.pauseRoutine(routine.id, routine.revision);
  assert.equal(paused.state, "PAUSED");
  let calls = 0;
  await assert.rejects(
    store.invokeManual(routine.id, { idempotencyKey: "paused-1", executor: () => { calls += 1; } }),
    PolicyError,
  );
  assert.equal(calls, 0);
  await assert.rejects(store.resumeRoutine(routine.id, routine.revision), ConflictError);

  const resumed = await store.resumeRoutine(routine.id, paused.revision);
  assert.equal(resumed.state, "ACTIVE");
  const invocation = await store.invokeManual(routine.id, {
    idempotencyKey: "after-resume",
    executor: () => { calls += 1; },
  });
  assert.equal(invocation.status, "COMPLETED");
  assert.equal(calls, 1);
});

test("transient failures retry and token exhaustion stops without more worker calls", async (t) => {
  const { store } = await fixture(t);
  const routine = await store.createRoutine(definition({ budget: { maxWorkers: 1, maxRuntimeMs: 100, maxRetries: 1, maxModelTokens: 5 } }));
  let attempts = 0;
  const retried = await store.invokeManual(routine.id, {
    idempotencyKey: "retry",
    executor: () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("temporary");
      }
      return { value: "ok", modelTokens: 2 };
    },
  });
  assert.equal(retried.status, "COMPLETED");
  assert.equal(retried.attempts, 2);

  let budgetCalls = 0;
  const exhausted = await store.invokeManual(routine.id, {
    idempotencyKey: "tokens",
    executor: () => {
      budgetCalls += 1;
      return { modelTokens: 6 };
    },
  });
  assert.equal(exhausted.status, "FAILED");
  assert.match(exhausted.error ?? "", /token budget exhausted/i);
  assert.equal(exhausted.attempts, 1);
  assert.equal(budgetCalls, 1);
});

test("runtime and worker limits bound execution", async (t) => {
  const { store } = await fixture(t);
  const routine = await store.createRoutine(definition({ budget: { maxWorkers: 1, maxRuntimeMs: 20, maxRetries: 0 } }));
  let observedAbort = false;
  const timedOut = await store.invokeManual(routine.id, {
    idempotencyKey: "timeout",
    executor: async ({ signal }) => {
      await delay(100);
      observedAbort = signal.aborted;
    },
  });
  assert.equal(timedOut.status, "FAILED");
  assert.match(timedOut.error ?? "", /runtime budget exhausted/i);
  await delay(100);
  assert.equal(observedAbort, true);

  const concurrent = await store.createRoutine(definition({ name: "concurrent", budget: { maxWorkers: 1, maxRuntimeMs: 200, maxRetries: 0 } }));
  let active = 0;
  let maximumActive = 0;
  const executor = async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await delay(20);
    active -= 1;
  };
  const [one, two] = await Promise.all([
    store.invokeManual(concurrent.id, { idempotencyKey: "one", executor }),
    store.invokeManual(concurrent.id, { idempotencyKey: "two", executor }),
  ]);
  assert.equal(one.status, "COMPLETED");
  assert.equal(two.status, "COMPLETED");
  assert.equal(maximumActive, 1);
});
