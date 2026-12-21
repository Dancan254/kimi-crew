import assert from "node:assert/strict";
import test from "node:test";
import { parseGitHubRepository } from "../src/delivery-adapters.js";
import { KimiExecutionPlanner, parsePlannedTask } from "../src/execution-planner.js";
import type { Task } from "../src/contracts.js";
import type { WorkerSession, WorkerSessionListener } from "../src/worker-session.js";
import { allowBoundedWorkerPermission, denyPermission } from "../src/execution-runtime.js";

function plannerOutput() {
  return {
    specification: {
      schema_version: "1.0",
      id: "spec-1",
      title: "Fix the bug",
      problem: "The test fails",
      outcome: "The test passes",
      acceptance_criteria: [{ id: "AC-1", statement: "Behavior works", verification: ["npm test"] }],
    },
    kind: "bug",
    acceptanceChecks: [{ criterionId: "AC-1", argv: ["npm", "test"], timeoutMs: 120000 }],
    commitMessage: "fix: correct behavior",
  };
}

test("strict Kimi planning output produces a durable validated plan", () => {
  const planned = parsePlannedTask(JSON.stringify(plannerOutput()));
  assert.equal(planned.specification.id, "spec-1");
  assert.equal(planned.executionPlan.kind, "bug");
  assert.equal(planned.executionPlan.planner, "kimi-code-specifier");
  assert.equal(planned.executionPlan.acceptanceChecks[0]?.criterionId, "AC-1");
  assert.throws(() => parsePlannedTask(`\`\`\`json\n${JSON.stringify(plannerOutput())}\n\`\`\``), /exactly one JSON object/);
  assert.throws(() => parsePlannedTask(JSON.stringify({ ...plannerOutput(), extra: true })), /unknown field/);
  const uncovered = plannerOutput();
  uncovered.acceptanceChecks[0]!.criterionId = "AC-2";
  assert.throws(() => parsePlannedTask(JSON.stringify(uncovered)), /unknown criterion/);
  const escaping = {
    ...plannerOutput(),
    acceptanceChecks: [{ ...plannerOutput().acceptanceChecks[0]!, cwd: "../outside" }],
  };
  assert.throws(() => parsePlannedTask(JSON.stringify(escaping)), /inside the candidate worktree/);
});

test("planner recovers one malformed final response without another repository inspection", async () => {
  const responses = ["The current repository needs concurrent coverage", JSON.stringify(plannerOutput())];
  const promptIds: string[] = [];
  let listener: WorkerSessionListener | undefined;
  const session: WorkerSession = {
    sessionId: "session-1",
    subscribe: (receive) => {
      listener = receive;
      return () => { listener = undefined; };
    },
    prompt: async (_content, options) => {
      const operationId = options?.operationId ?? "missing";
      promptIds.push(operationId);
      listener?.({
        type: "update",
        sessionId: "session-1",
        operationId,
        at: new Date().toISOString(),
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: responses.shift()! } },
      });
      return { operationId, status: "COMPLETED" };
    },
    steer: async () => { throw new Error("not used"); },
    cancel: async () => {},
    close: async () => {},
  };
  const planner = new KimiExecutionPlanner({
    factory: { create: async () => session, resume: async () => session },
    timeoutMs: 10_000,
  });
  const task = {
    id: "task-1",
    objective: "Plan bounded work",
    currentAttempt: 1,
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src/**"] },
  } as Task;
  const observed: string[] = [];

  const planned = await planner.plan(task, (_assignment, update) => observed.push(update.summary));

  assert.equal(planned.specification.id, "spec-1");
  assert.equal(promptIds.length, 2);
  assert.match(promptIds[1]!, /:result-recovery$/);
  assert.ok(observed.includes("Retrying the structured specification without repository changes"));
});

test("planner session creation is bounded and late sessions are closed", async () => {
  let resolveSession!: (session: WorkerSession) => void;
  let closed = false;
  const lateSession = {
    close: async () => { closed = true; },
  } as unknown as WorkerSession;
  const planner = new KimiExecutionPlanner({
    timeoutMs: 20,
    factory: {
      create: () => new Promise<WorkerSession>((resolve) => { resolveSession = resolve; }),
      resume: () => Promise.reject(new Error("not used")),
    },
  });
  const task = {
    id: "task-1",
    objective: "Plan bounded work",
    currentAttempt: 1,
    repository: { id: "repo", root: "/repo", defaultBranch: "main", writablePaths: ["src/**"] },
  } as Task;
  const observed: string[] = [];
  const planning = planner.plan(task, (_assignment, update) => observed.push(update.summary));
  await assert.rejects(planning, /session creation timed out/);
  assert.ok(observed.includes("Kimi specification failed"));
  resolveSession(lateSession);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closed, true);
});

test("worker permissions deny irreversible actions and select allow-once for bounded work", () => {
  assert.deepEqual(denyPermission(), { outcome: "cancelled" });
  assert.deepEqual(allowBoundedWorkerPermission({
    options: [{ optionId: "allow-once" }],
    toolCall: { title: "npm test", rawInput: { command: "npm test" } },
  }), { outcome: "selected", optionId: "allow-once" });
  assert.deepEqual(allowBoundedWorkerPermission({
    options: [{ optionId: "approved", name: "Approve once", kind: "allow_once" }],
    toolCall: { title: "npm test", rawInput: { command: "npm test" } },
  }), { outcome: "selected", optionId: "approved" });
  for (const command of ["git push origin branch", "git commit -m unsafe", "npm publish", "rm -rf /tmp/example", "kubectl apply -f deploy.yaml"]) {
    assert.deepEqual(allowBoundedWorkerPermission({
      options: [{ optionId: "allow-once" }],
      toolCall: { title: command, rawInput: { command } },
    }), { outcome: "cancelled" }, command);
  }
});

test("GitHub origin parsing supports HTTPS and SSH without accepting other hosts", () => {
  assert.equal(parseGitHubRepository("git@github.com:Owner/project.git"), "Owner/project");
  assert.equal(parseGitHubRepository("https://github.com/Owner/project.git"), "Owner/project");
  assert.equal(parseGitHubRepository("ssh://git@github.com/Owner/project.git"), "Owner/project");
  assert.throws(() => parseGitHubRepository("https://example.com/Owner/project.git"), /supported GitHub/);
});
