import assert from "node:assert/strict";
import test from "node:test";
import {
  CONTRACT_VERSION,
  type Approval,
  type CompletionReport,
  type RepositoryScope,
  type SteeringEvent,
  type Task,
} from "../src/contracts.js";
import type {
  ApprovalFilter,
  CreateTaskCommand,
  CrewControl,
  DecideApprovalCommand,
  SteerTaskCommand,
} from "../src/control-api.js";
import { TelegramConnector, type TelegramUpdate } from "../src/telegram.js";

const repository: RepositoryScope = {
  id: "repo-1",
  root: "/workspace/repo",
  defaultBranch: "main",
  writablePaths: ["src/**"],
};

class FakeControl implements CrewControl {
  readonly tasks = new Map<string, Task>();
  readonly reports = new Map<string, CompletionReport>();
  readonly createCommands: CreateTaskCommand[] = [];
  readonly steeringCommands: SteerTaskCommand[] = [];
  readonly decisions: DecideApprovalCommand[] = [];
  approvals: Approval[] = [approval("ap_1"), approval("ap_2")];

  constructor() {
    this.tasks.set("task_1", task("task_1"));
  }

  async createTask(command: CreateTaskCommand): Promise<Task> {
    this.createCommands.push(command);
    const created = task(`task_${this.tasks.size + 1}`, command);
    this.tasks.set(created.id, created);
    return created;
  }

  async listTasks(): Promise<readonly Task[]> {
    return [...this.tasks.values()];
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.tasks.get(taskId);
  }

  async steerTask(command: SteerTaskCommand): Promise<SteeringEvent> {
    this.steeringCommands.push(command);
    return {
      schemaVersion: CONTRACT_VERSION,
      id: `steer_${this.steeringCommands.length}`,
      taskId: command.taskId,
      sequence: this.steeringCommands.length,
      clientKey: command.clientKey,
      intent: command.intent,
      instruction: command.instruction,
      actor: command.actor,
      status: "RECEIVED",
      receivedAt: new Date().toISOString(),
    };
  }

  async listApprovals(filter: ApprovalFilter): Promise<readonly Approval[]> {
    return this.approvals.filter((item) =>
      (!filter.taskId || item.taskId === filter.taskId)
      && (!filter.status || item.status === filter.status)
    );
  }

  async decideApproval(command: DecideApprovalCommand): Promise<Approval | undefined> {
    this.decisions.push(command);
    const existing = this.approvals.find((item) => item.id === command.approvalId);
    if (!existing) {
      return undefined;
    }
    const decided = { ...existing, status: command.decision };
    this.approvals = this.approvals.map((item) => item.id === decided.id ? decided : item);
    return decided;
  }

  async getCompletionReport(taskId: string): Promise<CompletionReport | undefined> {
    return this.reports.get(taskId);
  }
}

function task(id: string, command?: CreateTaskCommand): Task {
  const timestamp = new Date().toISOString();
  return {
    schemaVersion: CONTRACT_VERSION,
    id,
    correlationId: id,
    intakeKey: command?.idempotencyKey ?? "initial",
    intakeHash: "hash",
    origin: command?.origin ?? { interface: "cli", actor: "test" },
    repository: command?.repository ?? repository,
    objective: command?.objective ?? "Existing task",
    state: "RUNNING",
    version: 1,
    workerIds: [],
    evidenceIds: [],
    steeringIds: [],
    approvalIds: [],
    blockers: [],
    limitations: [],
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function approval(id: string): Approval {
  return {
    schemaVersion: CONTRACT_VERSION,
    id,
    taskId: "task_1",
    kind: "DEPLOYMENT",
    actionDigest: "0123456789abcdef",
    context: { environment: "staging", version: 42 },
    status: "PENDING",
    requestedBy: "worker",
    requestedAt: new Date().toISOString(),
  };
}

function update(
  updateId: number,
  text: string,
  options: { userId?: number; chatId?: number; chatType?: "private" | "group" } = {},
): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: options.userId ?? 10 },
      chat: { id: options.chatId ?? 20, type: options.chatType ?? "private" },
      text,
    },
  };
}

function successfulTelegramFetch(sent: Array<Record<string, unknown>>): typeof fetch {
  return async (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    sent.push(body);
    return new Response(JSON.stringify({ ok: true, result: true }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
}

function connector(control: FakeControl, sent: Array<Record<string, unknown>>): TelegramConnector {
  return new TelegramConnector({
    control,
    botToken: "test-token",
    authorizedUserId: 10,
    authorizedChatId: 20,
    repository,
    fetchTransport: successfulTelegramFetch(sent),
    retryDelayMs: 0,
  });
}

test("Telegram rejects groups and mismatched IDs and deduplicates task updates", async () => {
  const control = new FakeControl();
  const sent: Array<Record<string, unknown>> = [];
  const telegram = connector(control, sent);

  assert.equal(await telegram.handleUpdate(update(1, "/task grouped", { chatType: "group" })), undefined);
  assert.equal(await telegram.handleUpdate(update(2, "/task wrong user", { userId: 11 })), undefined);
  assert.equal(await telegram.handleUpdate(update(3, "/task wrong chat", { chatId: 21 })), undefined);
  assert.equal(control.createCommands.length, 0);
  assert.equal(sent.length, 0);

  const response = await telegram.handleUpdate(update(4, "/task Implement connector"));
  assert.match(response ?? "", /Task created: task_2/);
  assert.equal(control.createCommands.length, 1);
  assert.equal(control.createCommands[0]?.idempotencyKey, "telegram:4");
  assert.equal(control.createCommands[0]?.origin.interface, "telegram");
  assert.equal(sent.length, 1);

  assert.equal(await telegram.handleUpdate(update(4, "/task Implement connector")), undefined);
  assert.equal(control.createCommands.length, 1);
  assert.equal(sent.length, 1);
});

test("Telegram reports built, verified, and blocked state and handles steering and approvals", async () => {
  const control = new FakeControl();
  control.reports.set("task_1", {
    built: ["Telegram command handler"],
    verified: ["npm test"],
    blocked: ["Production credentials unavailable"],
    limitations: ["Staging only"],
    evidence: ["evidence-1"],
  });
  const sent: Array<Record<string, unknown>> = [];
  const telegram = connector(control, sent);

  const status = await telegram.handleUpdate(update(10, "/status task_1"));
  assert.match(status ?? "", /Built:\n- Telegram command handler/);
  assert.match(status ?? "", /Verified:\n- npm test/);
  assert.match(status ?? "", /Blocked:\n- Production credentials unavailable/);

  await telegram.handleUpdate(update(11, "/steer task_1 Add retry tests"));
  await telegram.handleUpdate(update(12, "/cancel task_1 Stop work"));
  await telegram.handleUpdate(update(13, "/queue task_1 Verify afterwards"));
  assert.deepEqual(control.steeringCommands.map((item) => item.intent), ["steer", "cancel", "queue"]);
  assert.equal(control.steeringCommands[0]?.instruction, "Add retry tests");
  assert.equal(control.steeringCommands[0]?.origin, "telegram");

  const pending = await telegram.handleUpdate(update(14, "/approve"));
  assert.match(pending ?? "", /ap_1 DEPLOYMENT task=task_1/);
  assert.match(pending ?? "", /Digest: 0123456789abcdef/);
  assert.match(pending ?? "", /"environment":"staging"/);
  assert.equal(control.decisions.length, 0);

  const approved = await telegram.handleUpdate(update(15, "/approve ap_1 Reviewed context"));
  assert.match(approved ?? "", /APPROVED: ap_1/);
  assert.equal(control.decisions[0]?.note, "Reviewed context");
  assert.equal(control.decisions[0]?.origin, "telegram");

  const rejected = await telegram.handleUpdate(update(16, "/reject ap_2 Unsafe action"));
  assert.match(rejected ?? "", /REJECTED: ap_2/);
  assert.deepEqual(control.decisions.map((item) => item.decision), ["APPROVED", "REJECTED"]);
});

test("Telegram polling retries transient failures and advances the update offset", async () => {
  const control = new FakeControl();
  let getUpdatesCalls = 0;
  let sendMessageCalls = 0;
  let observedOffset: unknown;
  const transport: typeof fetch = async (input, init) => {
    const method = String(input).split("/").at(-1);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    if (method === "getUpdates") {
      getUpdatesCalls += 1;
      if (getUpdatesCalls <= 2) {
        throw new Error("temporary network failure");
      }
      observedOffset = body.offset;
      return new Response(JSON.stringify({
        ok: true,
        result: body.offset === 101 ? [] : [update(100, "/status task_1")],
      }), { status: 200 });
    }
    sendMessageCalls += 1;
    if (sendMessageCalls <= 2) {
      return new Response("unavailable", { status: 503 });
    }
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  const telegram = new TelegramConnector({
    control,
    botToken: "test-token",
    authorizedUserId: 10,
    authorizedChatId: 20,
    fetchTransport: transport,
    maxRetries: 2,
    retryDelayMs: 0,
  });

  assert.equal(await telegram.pollOnce(), 1);
  assert.equal(getUpdatesCalls, 3);
  assert.equal(sendMessageCalls, 3);
  assert.equal(await telegram.pollOnce(), 0);
  assert.equal(observedOffset, 101);
});

test("Telegram transport retries are bounded", async () => {
  let calls = 0;
  const telegram = new TelegramConnector({
    control: new FakeControl(),
    botToken: "test-token",
    authorizedUserId: 10,
    authorizedChatId: 20,
    fetchTransport: async () => {
      calls += 1;
      throw new Error("network down");
    },
    maxRetries: 2,
    retryDelayMs: 0,
  });

  await assert.rejects(() => telegram.pollOnce(), /network down/);
  assert.equal(calls, 3);
});
