import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GithubWebhookHandler, type GithubWebhookRequest } from "../src/github-webhook.js";
import { RoutineStore, type RoutineDefinition } from "../src/routines.js";

const secret = "test-webhook-secret";
const payload = JSON.stringify({
  action: "opened",
  repository: { full_name: "example/kimi-crew" },
  issue: { labels: [{ name: "automation" }] },
  sender: { login: "octocat" },
});

function signature(rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

function request(rawBody = payload, deliveryId = "delivery-1"): GithubWebhookRequest {
  return { rawBody: Buffer.from(rawBody), signature: signature(rawBody), deliveryId, event: "issues" };
}

function definition(overrides: Partial<RoutineDefinition> = {}): RoutineDefinition {
  return {
    name: "issue-triage",
    trigger: { type: "github_issue", repository: "example/kimi-crew", actions: ["opened"] },
    eligibility: ["label:automation", "sender:octocat"],
    workflow: "triage",
    state: "ACTIVE",
    budget: { maxWorkers: 1, maxRuntimeMs: 100, maxRetries: 0, maxModelTokens: 50 },
    failureBehavior: "FAIL",
    approvalRequirements: [],
    ...overrides,
  };
}

async function fixture(t: import("node:test").TestContext): Promise<{
  store: RoutineStore;
  handler: GithubWebhookHandler;
  directory: string;
}> {
  const directory = await mkdtemp(join(tmpdir(), "kimi-github-"));
  t.after(async () => rm(directory, { recursive: true, force: true }));
  const store = new RoutineStore(join(directory, "routines.json"));
  const handler = new GithubWebhookHandler({ secret, routines: store });
  return { store, handler, directory };
}

test("valid raw-body HMAC and delivery IDs make webhook invocation idempotent across restarts", async (t) => {
  const { store, handler, directory } = await fixture(t);
  const routine = await store.createRoutine(definition());
  let calls = 0;
  const first = await handler.handle(request(), () => {
    calls += 1;
    return { value: { triaged: true }, modelTokens: 4 };
  });
  assert.equal(first.status, "PROCESSED");
  assert.equal(first.invocations.length, 1);
  assert.equal(first.invocations[0]?.routineId, routine.id);
  assert.equal(calls, 1);

  const duplicate = await handler.handle(request(), () => { calls += 1; });
  assert.equal(duplicate.status, "DUPLICATE");
  assert.equal(duplicate.invocations[0]?.id, first.invocations[0]?.id);
  assert.equal(calls, 1);
  const receipt = await handler.getDelivery("delivery-1");
  assert.equal(receipt?.status, "PROCESSED");
  assert.deepEqual(receipt?.invocationIds, [first.invocations[0]?.id]);

  const restarted = new GithubWebhookHandler({ secret, routines: new RoutineStore(join(directory, "routines.json")) });
  const afterRestart = await restarted.handle(request());
  assert.equal(afterRestart.status, "DUPLICATE");
  assert.equal(afterRestart.invocations[0]?.status, "COMPLETED");
  assert.equal(calls, 1);
});

test("invalid signatures are rejected before receipts or workers", async (t) => {
  const { store, handler } = await fixture(t);
  await store.createRoutine(definition());
  let calls = 0;
  const invalid = { ...request(), signature: `sha256=${"0".repeat(64)}` };
  await assert.rejects(handler.handle(invalid, () => { calls += 1; }), /Invalid GitHub webhook signature/);
  assert.equal(calls, 0);
  assert.equal(await handler.getDelivery("delivery-1"), undefined);

  const differentRawBody = `${payload}\n`;
  await assert.rejects(handler.handle({ ...request(), rawBody: differentRawBody }, () => { calls += 1; }), /Invalid GitHub webhook signature/);
  assert.equal(calls, 0);
});

test("paused routines and unmet eligibility never start workers", async (t) => {
  const { store, handler } = await fixture(t);
  const paused = await store.createRoutine(definition());
  await store.pauseRoutine(paused.id, paused.revision);
  let calls = 0;
  const pausedResult = await handler.handle(request(payload, "paused-delivery"), () => { calls += 1; });
  assert.equal(pausedResult.status, "NO_MATCH");
  assert.equal(pausedResult.invocations.length, 0);

  await store.createRoutine(definition({ name: "label-gated", eligibility: ["label:security"] }));
  const ineligibleResult = await handler.handle(request(payload, "ineligible-delivery"), () => { calls += 1; });
  assert.equal(ineligibleResult.status, "NO_MATCH");
  assert.equal(ineligibleResult.eligibleRoutineIds.length, 0);
  assert.equal(calls, 0);

  const wrongAction = JSON.stringify({ ...JSON.parse(payload), action: "closed" });
  const actionResult = await handler.handle(request(wrongAction, "wrong-action"), () => { calls += 1; });
  assert.equal(actionResult.status, "NO_MATCH");
  assert.equal(calls, 0);
});
