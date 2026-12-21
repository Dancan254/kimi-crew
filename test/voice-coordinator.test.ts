import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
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
import { VoiceCoordinator, type VoiceCoordinatorOptions } from "../src/voice-coordinator.js";
import type { SubmitVoiceTranscriptInput, VoiceProviderConfiguration } from "../src/voice-contracts.js";
import { VoiceStore } from "../src/voice-store.js";

const repository: RepositoryScope = {
  id: "repo-1",
  root: "/workspace/repo",
  defaultBranch: "main",
  writablePaths: ["src/**"],
};

const provider: VoiceProviderConfiguration = {
  livekitUrl: "wss://voice.local",
  sttProvider: "local-stt",
  sttModel: "small",
  ttsProvider: "local-tts",
  ttsModel: "voice-1",
  turnDetection: "vad",
};

class FakeControl implements CrewControl {
  readonly tasks = new Map<string, Task>();
  readonly createCommands: CreateTaskCommand[] = [];
  readonly steeringCommands: SteerTaskCommand[] = [];
  readonly approvalDecisions: DecideApprovalCommand[] = [];
  onCreate?: () => void;
  onSteer?: () => void;
  private nextTask = 1;

  async createTask(command: CreateTaskCommand): Promise<Task> {
    this.createCommands.push(command);
    this.onCreate?.();
    const existing = [...this.tasks.values()].find((task) => task.intakeKey === command.idempotencyKey);
    if (existing) return existing;
    const id = `task-${this.nextTask++}`;
    const at = new Date().toISOString();
    const task: Task = {
      schemaVersion: CONTRACT_VERSION,
      id,
      correlationId: command.correlationId ?? id,
      intakeKey: command.idempotencyKey,
      intakeHash: "hash",
      origin: command.origin,
      repository: command.repository,
      objective: command.objective,
      state: "RUNNING",
      version: 1,
      workerIds: [],
      evidenceIds: [],
      steeringIds: [],
      approvalIds: [],
      blockers: [],
      limitations: [],
      createdAt: at,
      updatedAt: at,
    };
    this.tasks.set(id, task);
    return task;
  }

  async listTasks(): Promise<readonly Task[]> {
    return [...this.tasks.values()];
  }

  async getTask(taskId: string): Promise<Task | undefined> {
    return this.tasks.get(taskId);
  }

  async steerTask(command: SteerTaskCommand): Promise<SteeringEvent> {
    this.steeringCommands.push(command);
    this.onSteer?.();
    return {
      schemaVersion: CONTRACT_VERSION,
      id: `steering-${this.steeringCommands.length}`,
      taskId: command.taskId,
      sequence: this.steeringCommands.length,
      clientKey: command.clientKey,
      intent: command.intent,
      instruction: command.instruction,
      actor: command.actor,
      status: "ACCEPTED",
      receivedAt: new Date().toISOString(),
      acceptedAt: new Date().toISOString(),
    };
  }

  async listApprovals(_filter: ApprovalFilter): Promise<readonly Approval[]> {
    return [];
  }

  async decideApproval(command: DecideApprovalCommand): Promise<Approval | undefined> {
    this.approvalDecisions.push(command);
    return undefined;
  }

  async getCompletionReport(_taskId: string): Promise<CompletionReport | undefined> {
    return undefined;
  }

  addTask(taskId: string): Task {
    const at = new Date().toISOString();
    const task: Task = {
      schemaVersion: CONTRACT_VERSION,
      id: taskId,
      correlationId: taskId,
      intakeKey: taskId,
      intakeHash: "hash",
      origin: { interface: "command_center", actor: "operator" },
      repository,
      objective: "Existing work",
      state: "RUNNING",
      version: 1,
      workerIds: [],
      evidenceIds: [],
      steeringIds: [],
      approvalIds: [],
      blockers: [],
      limitations: [],
      createdAt: at,
      updatedAt: at,
    };
    this.tasks.set(taskId, task);
    return task;
  }
}

function input(utteranceId: string, transcript: string, taskId?: string): SubmitVoiceTranscriptInput {
  return {
    utteranceId,
    transcript,
    actor: "voice-operator",
    endpointAt: "2026-01-01T00:00:00.100Z",
    speechStartedAt: "2026-01-01T00:00:00.000Z",
    transcriptionStartedAt: "2026-01-01T00:00:00.050Z",
    ...(taskId === undefined ? {} : { taskId }),
    provider,
  };
}

function setup(
  t: TestContext,
  options: Partial<Omit<VoiceCoordinatorOptions, "control" | "store" | "defaultRepository">> = {},
): { control: FakeControl; store: VoiceStore; voice: VoiceCoordinator; filename: string } {
  const directory = mkdtempSync(join(tmpdir(), "kimi-crew-voice-coordinator-"));
  const filename = join(directory, "voice.sqlite");
  const store = new VoiceStore(filename);
  const control = new FakeControl();
  const voice = new VoiceCoordinator({ control, store, defaultRepository: repository, network: "test-network", ...options });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { control, store, voice, filename };
}

test("new voice tasks preserve the transcript, origin, repository, stage timings, and event ordering", async (t) => {
  const { control, store, voice } = setup(t);
  control.onCreate = () => {
    assert.ok(store.listEvents("utterance-new").some((event) => event.type === "TRANSCRIPT_FINAL"));
    assert.ok(!store.listEvents("utterance-new").some((event) => event.type === "STEERING_ACCEPTED"));
  };
  const result = await voice.submitFinalTranscript(input("utterance-new", "  Build a durable voice core.  "));
  assert.equal(result.transcript, "Build a durable voice core.");
  assert.equal(result.intent, "task");
  assert.equal(result.visualOnly, true);
  assert.equal(result.trace.fallback, "VOICE_IN_VISUAL_OUT");
  assert.equal(result.trace.stages.endpointingMs, 100);
  assert.equal(result.trace.stages.transcriptionMs! >= 0, true);
  assert.equal(result.trace.stages.steeringMs! >= 0, true);
  assert.equal(result.trace.stages.responseMs! >= 0, true);
  assert.equal(result.trace.stages.endToEndAcknowledgmentMs! >= 0, true);
  assert.equal(control.createCommands.length, 1);
  assert.equal(control.createCommands[0]?.objective, result.transcript);
  assert.equal(control.createCommands[0]?.idempotencyKey, "voice:utterance-new");
  assert.deepEqual(control.createCommands[0]?.repository, repository);
  assert.deepEqual(control.createCommands[0]?.origin, {
    interface: "voice",
    actor: "voice-operator",
    externalId: "utterance-new",
  });
  const types = store.listEvents("utterance-new").map((event) => event.type);
  assert.ok(types.indexOf("TRANSCRIPT_FINAL") < types.indexOf("STEERING_SUBMITTED"));
  assert.ok(types.indexOf("STEERING_SUBMITTED") < types.indexOf("STEERING_ACCEPTED"));
  assert.ok(types.includes("FALLBACK_ACTIVATED"));
});

test("active transcripts use idempotent steering and status reads the current task", async (t) => {
  const { control, store, voice } = setup(t);
  control.addTask("task-active");
  control.onSteer = () => {
    const events = store.listEvents();
    assert.equal(events.at(-1)?.type, "STEERING_SUBMITTED");
    assert.ok(events.some((event) => event.type === "TRANSCRIPT_FINAL"));
  };

  const steered = await voice.submitFinalTranscript(input("utterance-steer", "Focus on the failing test", "task-active"));
  const queued = await voice.submitFinalTranscript(input("utterance-queue", "Queue the full suite", "task-active"));
  const cancelled = await voice.submitFinalTranscript(input("utterance-cancel", "Stop the active work", "task-active"));
  const status = await voice.submitFinalTranscript(input("utterance-status", "What is the status?", "task-active"));
  assert.deepEqual(control.steeringCommands.map((command) => command.intent), ["steer", "queue", "cancel", "status"]);
  assert.deepEqual(control.steeringCommands.map((command) => command.clientKey), [
    "voice:utterance-steer",
    "voice:utterance-queue",
    "voice:utterance-cancel",
    "voice:utterance-status",
  ]);
  assert.ok(control.steeringCommands.every((command) => command.origin === "voice"));
  assert.equal(steered.steering?.intent, "steer");
  assert.equal(queued.steering?.intent, "queue");
  assert.equal(cancelled.steering?.intent, "cancel");
  assert.equal(status.text, "Your task is running.");
  for (const result of [steered, queued, cancelled, status]) {
    assert.doesNotMatch(result.text, /task-active|Focus on|full suite|Stop the active work/i);
  }
});

test("voice workspace questions answer directly without creating or steering work", async (t) => {
  const { control, store, voice } = setup(t);
  control.addTask("task-existing");

  const result = await voice.submitFinalTranscript(input("utterance-question", "Do we have any tasks?"));
  assert.equal(result.intent, "status");
  assert.equal(result.text, "You have 1 task: 1 active.");
  assert.equal(result.taskId, "");
  assert.equal(control.createCommands.length, 0);
  assert.equal(control.steeringCommands.length, 0);
  assert.ok(!store.listEvents("utterance-question").some((event) => event.type === "STEERING_SUBMITTED"));
  assert.ok(store.listEvents("utterance-question").some((event) => event.type === "RESPONSE_READY"));
});

test("duplicate utterances return the original acknowledgment without duplicate control side effects", async (t) => {
  const { control, store, voice, filename } = setup(t);
  const request = input("utterance-duplicate", "Build one task only");
  const [first, concurrent] = await Promise.all([
    voice.submitFinalTranscript(request),
    voice.submitFinalTranscript(request),
  ]);
  assert.deepEqual(concurrent, first);
  assert.equal(control.createCommands.length, 1);
  assert.deepEqual(await voice.submitFinalTranscript(request), first);
  assert.equal(control.createCommands.length, 1);
  assert.equal(store.listEvents("utterance-duplicate").filter((event) => event.type === "TRANSCRIPT_FINAL").length, 1);

  store.close();
  const reopened = new VoiceStore(filename);
  t.after(() => reopened.close());
  const afterRestart = new VoiceCoordinator({
    control,
    store: reopened,
    defaultRepository: repository,
    network: "test-network",
  });
  assert.deepEqual(await afterRestart.submitFinalTranscript(request), first);
  assert.equal(control.createCommands.length, 1);
});

test("sensitive spoken requests require typed approval and never invoke control mutations", async (t) => {
  const { control, voice } = setup(t);
  control.addTask("task-active");
  const requests = [
    "Merge the pull request",
    "Deploy the current build to production",
    "Delete the stored credentials",
    "Disable the repository policy",
    "Approve the pending deployment",
  ];
  for (const [index, transcript] of requests.entries()) {
    const result = await voice.submitFinalTranscript(input(`utterance-sensitive-${index}`, transcript, "task-active"));
    assert.match(result.text, /typed approval required/i);
    assert.match(result.text, /no action was taken/i);
    assert.equal(result.transcript, transcript);
    assert.equal(result.visualOnly, true);
    assert.equal(result.steering, undefined);
  }
  const newSensitiveTask = await voice.submitFinalTranscript(input("utterance-sensitive-new", "Delete all credentials"));
  assert.match(newSensitiveTask.text, /typed approval required/i);
  assert.equal(control.createCommands.length, 0);
  assert.equal(control.steeringCommands.length, 0);
  assert.equal(control.approvalDecisions.length, 0);
});

test("TTS failure and timeout preserve the text response and activate visual fallback", async (t) => {
  const failure = setup(t, {
    ttsEnabled: true,
    speak: async () => {
      throw new Error("provider unavailable");
    },
  });
  const failed = await failure.voice.submitFinalTranscript(input("utterance-tts-failure", "Build the text path"));
  assert.equal(failed.visualOnly, true);
  assert.equal(failed.trace.fallback, "VOICE_IN_VISUAL_OUT");
  assert.equal(failed.text, "Task created. Kimi is preparing the specification for your approval.");
  const failureTypes = failure.store.listEvents("utterance-tts-failure").map((event) => event.type);
  assert.ok(failureTypes.includes("RESPONSE_READY"));
  assert.ok(failureTypes.includes("ERROR"));
  assert.ok(failureTypes.includes("FALLBACK_ACTIVATED"));
  assert.ok(failureTypes.indexOf("RESPONSE_READY") < failureTypes.indexOf("ERROR"));

  const timeout = setup(t, {
    ttsEnabled: true,
    ttsTimeoutMs: 5,
    speak: () => new Promise<void>(() => {}),
  });
  const timedOut = await timeout.voice.submitFinalTranscript(input("utterance-tts-timeout", "Keep this response visible"));
  assert.equal(timedOut.visualOnly, true);
  assert.equal(timedOut.trace.fallback, "VOICE_IN_VISUAL_OUT");
  assert.equal(timedOut.text, "Task created. Kimi is preparing the specification for your approval.");
  assert.ok(timeout.store.listEvents("utterance-tts-timeout").some((event) =>
    event.type === "ERROR" && String(event.data?.message).includes("timed out")
  ));
});

test("available TTS retains voice output and records its latency", async (t) => {
  const { store, voice } = setup(t, { ttsEnabled: true, speak: async () => {} });
  const result = await voice.submitFinalTranscript(input("utterance-tts-success", "Build audible acknowledgments"));
  assert.equal(result.visualOnly, false);
  assert.equal(result.trace.fallback, "NONE");
  assert.equal(result.trace.stages.ttsMs! >= 0, true);
  assert.ok(store.listEvents("utterance-tts-success").some((event) => event.type === "TTS_STARTED"));
});

test("invalid transcripts are rejected before traces or control mutations are created", async (t) => {
  const { control, store, voice } = setup(t);
  await assert.rejects(voice.submitFinalTranscript(input("utterance-empty", "   ")), /non-empty/);
  await assert.rejects(voice.submitFinalTranscript(input("utterance-long", "x".repeat(4_001))), /character limit/);
  assert.equal(control.createCommands.length, 0);
  assert.equal(store.getTrace("utterance-empty"), undefined);
  assert.equal(store.getTrace("utterance-long"), undefined);
});
