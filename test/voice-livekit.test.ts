import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { PlaybackSpeechHandle } from "../src/voice-playback.js";
import type {
  SubmitVoiceTranscriptInput,
  VoiceAcknowledgment,
  VoiceProviderConfiguration,
} from "../src/voice-contracts.js";
import {
  LiveKitVoiceRuntime,
  observeVoiceRuntimeEvent,
  type LiveKitVoiceRuntimeOptions,
  type VoiceRuntimeEvent,
  type VoiceRuntimeEventType,
  type VoiceSpeechSession,
} from "../src/voice-livekit.js";
import { VoiceStore } from "../src/voice-store.js";

const PROVIDER: VoiceProviderConfiguration = {
  livekitUrl: "wss://voice.example.test",
  sttProvider: "openai",
  sttModel: "gpt-4o-mini-transcribe",
  ttsProvider: "openai",
  ttsModel: "gpt-4o-mini-tts",
  turnDetection: "vad",
};

class FakeHandle implements PlaybackSpeechHandle {
  readonly interrupts: boolean[] = [];
  private readonly callbacks = new Set<() => void>();

  interrupt(force?: boolean): void {
    this.interrupts.push(force ?? false);
    for (const callback of this.callbacks) {
      callback();
    }
  }

  addDoneCallback(callback: () => void): void {
    this.callbacks.add(callback);
  }
}

class FakeSession implements VoiceSpeechSession<FakeHandle> {
  readonly said: string[] = [];
  readonly handles: FakeHandle[] = [];
  readonly interruptions: boolean[] = [];
  readonly commits: string[] = [];
  waitForPlayout?: (handle: FakeHandle) => Promise<unknown>;

  say(text: string): FakeHandle {
    this.said.push(text);
    const handle = new FakeHandle();
    this.handles.push(handle);
    return handle;
  }

  interrupt(options: { force: boolean }): void {
    this.interruptions.push(options.force);
  }

  commitUserTurn(): void {
    this.commits.push("commit");
  }

  clearUserTurn(): void {
    this.commits.push("clear");
  }
}

function input(utteranceId: string, transcript = "Build the voice runtime"): SubmitVoiceTranscriptInput {
  return {
    utteranceId,
    transcript,
    actor: "voice-user",
    endpointAt: "2026-01-01T00:00:00.000Z",
    speechStartedAt: "2025-12-31T23:59:59.500Z",
    transcriptionStartedAt: "2025-12-31T23:59:59.800Z",
    taskId: `task-${utteranceId}`,
    provider: PROVIDER,
  };
}

function withoutTask(utteranceId: string, transcript: string): SubmitVoiceTranscriptInput {
  const value = input(utteranceId, transcript);
  delete value.taskId;
  return value;
}

function acknowledgment(utteranceId: string, text = "Task received."): VoiceAcknowledgment {
  const at = "2026-01-01T00:00:00.100Z";
  const provider = PROVIDER;
  return {
    utteranceId,
    taskId: `task-${utteranceId}`,
    intent: "task",
    transcript: "Build the voice runtime",
    text,
    visualOnly: false,
    trace: {
      schemaVersion: 1,
      utteranceId,
      correlationId: `cor-${utteranceId}`,
      taskId: `task-${utteranceId}`,
      actor: "voice-user",
      transcript: "Build the voice runtime",
      intent: "task",
      endpointAt: "2026-01-01T00:00:00.000Z",
      staleResponseSuppressions: 0,
      fallback: "NONE",
      provider,
      stages: {},
      createdAt: at,
      updatedAt: at,
    },
  };
}

function setup(overrides: Partial<LiveKitVoiceRuntimeOptions<FakeHandle>> = {}) {
  const events: VoiceRuntimeEvent[] = [];
  const submitted: SubmitVoiceTranscriptInput[] = [];
  const options: LiveKitVoiceRuntimeOptions<FakeHandle> = {
    coordinator: {
      submitFinalTranscript: (value) => {
        submitted.push(value);
        return acknowledgment(value.utteranceId);
      },
    },
    provider: PROVIDER,
    publish: async (event) => {
      events.push(event);
    },
    createId: (() => {
      let id = 0;
      return () => `event-${++id}`;
    })(),
    ...overrides,
  };
  return { runtime: new LiveKitVoiceRuntime(options), events, submitted };
}

function flush(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("LiveKitVoiceRuntime", () => {
  it("publishes the visible final transcript before coordinator submission and returns visual text without TTS", async () => {
    const order: string[] = [];
    const events: VoiceRuntimeEvent[] = [];
    const runtime = new LiveKitVoiceRuntime({
      coordinator: {
        submitFinalTranscript: (value) => {
          order.push("submit");
          return acknowledgment(value.utteranceId);
        },
      },
      provider: {
        livekitUrl: PROVIDER.livekitUrl!,
        sttProvider: PROVIDER.sttProvider,
        sttModel: PROVIDER.sttModel,
        turnDetection: PROVIDER.turnDetection,
      },
      publish: async (event) => {
        events.push(event);
        if (event.type === "TRANSCRIPT_FINAL") {
          order.push("publish");
        }
      },
    });

    const result = await runtime.handleFinalTranscript(input("u1"));
    assert.deepEqual(order, ["publish", "submit"]);
    assert.equal(result.visualOnly, true);
    assert.equal(result.speech, "DISABLED");
    assert.equal(result.text, "Task received.");
    assert.deepEqual(events.map((event) => event.type), ["TRANSCRIPT_FINAL", "RESPONSE_READY"]);
    assert.equal(events[0]?.data?.provider, PROVIDER);
    assert.equal(events[1]?.data?.stages !== undefined, true);
  });

  it("adopts a new task ID and reuses it for correction and cancellation utterances", async () => {
    const submitted: SubmitVoiceTranscriptInput[] = [];
    const { runtime } = setup({
      coordinator: {
        submitFinalTranscript: (value) => {
          submitted.push(value);
          return {
            ...acknowledgment(value.utteranceId),
            taskId: value.taskId ?? "task-created",
          };
        },
      },
    });

    await runtime.handleFinalTranscript(withoutTask("create", "Create a task"));
    await runtime.handleFinalTranscript(withoutTask("correct", "Correct the task"));
    await runtime.handleFinalTranscript(withoutTask("cancel", "Cancel the task"));

    assert.equal(runtime.getActiveTaskId(), "task-created");
    assert.equal(submitted[0]?.taskId, undefined);
    assert.deepEqual(submitted.slice(1).map((value) => value.taskId), ["task-created", "task-created"]);
  });

  it("omits an empty first task ID and allows a later task, correction, and cancellation", async () => {
    const submitted: SubmitVoiceTranscriptInput[] = [];
    const { runtime } = setup({
      coordinator: {
        submitFinalTranscript: (value) => {
          submitted.push(value);
          if (value.utteranceId === "sensitive") {
            return {
              ...acknowledgment(value.utteranceId, "Typed approval required."),
              taskId: "",
              visualOnly: true,
            };
          }
          return {
            ...acknowledgment(value.utteranceId),
            taskId: value.taskId || "task-after-sensitive",
          };
        },
      },
    });
    const sensitive = withoutTask("sensitive", "Delete credentials");
    sensitive.taskId = "";

    await runtime.handleFinalTranscript(sensitive);
    assert.equal(Object.hasOwn(submitted[0]!, "taskId"), false);
    assert.equal(runtime.getActiveTaskId(), undefined);

    await runtime.handleFinalTranscript(withoutTask("create-after-sensitive", "Create a task"));
    await runtime.handleFinalTranscript(withoutTask("correct-after-sensitive", "Correct the task"));
    await runtime.handleFinalTranscript(withoutTask("cancel-after-sensitive", "Cancel the task"));

    assert.equal(runtime.getActiveTaskId(), "task-after-sensitive");
    assert.deepEqual(submitted.slice(1).map((value) => value.taskId), [
      undefined,
      "task-after-sensitive",
      "task-after-sensitive",
    ]);
  });

  it("switches from task A to task B through manual RPC context", async () => {
    const submitted: SubmitVoiceTranscriptInput[] = [];
    const session = new FakeSession();
    const { runtime } = setup({
      session,
      activeTaskId: "task-a",
      coordinator: {
        submitFinalTranscript: (value) => {
          submitted.push(value);
          return {
            ...acknowledgment(value.utteranceId),
            taskId: value.taskId || "task-a",
          };
        },
      },
    });

    await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "switch-to-b", taskId: "task-b" }));
    await runtime.handleFinalTranscript(withoutTask("correct-b", "Correct task B"));
    await runtime.handleFinalTranscript(withoutTask("cancel-b", "Cancel task B"));

    assert.equal(runtime.getActiveTaskId(), "task-b");
    assert.deepEqual(submitted.map((value) => value.taskId), ["task-b", "task-b"]);
  });

  it("keeps manual task B selected when task A completes in flight", async () => {
    let completeA!: (value: VoiceAcknowledgment) => void;
    const pendingA = new Promise<VoiceAcknowledgment>((resolve) => {
      completeA = resolve;
    });
    const submitted: SubmitVoiceTranscriptInput[] = [];
    const session = new FakeSession();
    const { runtime } = setup({
      session,
      activeTaskId: "task-a",
      coordinator: {
        submitFinalTranscript: (value) => {
          submitted.push(value);
          if (value.utteranceId === "a-in-flight") {
            return pendingA;
          }
          return {
            ...acknowledgment(value.utteranceId),
            intent: value.utteranceId === "cancel-b-after-race" ? "cancel" : "steer",
            taskId: "task-a",
          };
        },
      },
    });
    const aInput = input("a-in-flight", "Create task A");
    aInput.taskId = "task-a";

    const aTurn = runtime.handleFinalTranscript(aInput);
    await flush();
    await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "select-b", taskId: "task-b" }));
    completeA({ ...acknowledgment("a-in-flight"), taskId: "task-a", intent: "task" });
    await aTurn;
    assert.equal(runtime.getActiveTaskId(), "task-b");

    await runtime.handleFinalTranscript(withoutTask("correct-b-after-race", "Correct task B"));
    assert.equal(runtime.getActiveTaskId(), "task-b");
    await runtime.handleFinalTranscript(withoutTask("cancel-b-after-race", "Cancel task B"));

    assert.equal(runtime.getActiveTaskId(), "task-b");
    assert.deepEqual(submitted.slice(1).map((value) => value.taskId), ["task-b", "task-b"]);
  });

  it("publishes an acknowledgment and starts playback without awaiting playout", async () => {
    const session = new FakeSession();
    session.waitForPlayout = () => new Promise(() => undefined);
    const { runtime, events } = setup({ session });

    const result = await runtime.handleFinalTranscript(input("u2", "  Build the voice runtime  "));
    assert.equal(result.visualOnly, false);
    assert.equal(result.speech, "PLAYING");
    assert.deepEqual(session.said, ["Task received."]);
    assert.deepEqual(events.map((event) => event.type), [
      "TRANSCRIPT_FINAL",
      "RESPONSE_READY",
      "TTS_STARTED",
      "PLAYBACK_STARTED",
    ]);
    assert.equal(typeof events.at(-1)?.data?.playbackStartedAt, "string");
  });

  it("uses the production coordinator composition once and returns before playout finishes", async () => {
    const session = new FakeSession();
    let finishPlayout!: () => void;
    session.waitForPlayout = () => new Promise<void>((resolve) => {
      finishPlayout = resolve;
    });
    const events: VoiceRuntimeEvent[] = [];
    let runtime: LiveKitVoiceRuntime<FakeHandle>;
    runtime = new LiveKitVoiceRuntime({
      coordinator: {
        submitFinalTranscript: async (value) => {
          const ack = acknowledgment(value.utteranceId);
          await runtime.scheduleSpeech(value.utteranceId, ack.text);
          return ack;
        },
      },
      provider: PROVIDER,
      session,
      speechHandledByCoordinator: true,
      publish: async (event) => {
        events.push(event);
      },
    });

    const result = await runtime.handleFinalTranscript(input("managed"));
    assert.equal(result.speech, "PLAYING");
    assert.equal(result.visualOnly, false);
    assert.deepEqual(session.said, ["Task received."]);
    assert.equal(events.some((event) => event.type === "RESPONSE_READY"), true);
    assert.equal(events.some((event) => event.type === "PLAYBACK_STARTED"), true);
    finishPlayout();
    await flush();
  });

  it("returns the visual response when production speech scheduling fails", async () => {
    const session = new FakeSession();
    session.say = () => {
      throw new Error("say failed");
    };
    const events: VoiceRuntimeEvent[] = [];
    let runtime: LiveKitVoiceRuntime<FakeHandle>;
    runtime = new LiveKitVoiceRuntime({
      coordinator: {
        submitFinalTranscript: async (value) => {
          const ack = acknowledgment(value.utteranceId);
          await runtime.scheduleSpeech(value.utteranceId, ack.text);
          return ack;
        },
      },
      provider: PROVIDER,
      session,
      speechHandledByCoordinator: true,
      publish: async (event) => {
        events.push(event);
      },
    });

    const result = await runtime.handleFinalTranscript(input("say-failure"));
    assert.equal(result.speech, "FAILED");
    assert.equal(result.visualOnly, true);
    assert.equal(events.some((event) => event.type === "RESPONSE_READY"), true);
    assert.equal(events.some((event) => event.type === "FALLBACK_ACTIVATED"), true);
  });

  it("uses the captured utterance generation when a delayed production response becomes stale", async () => {
    const session = new FakeSession();
    let releaseOld!: () => void;
    const oldCoordinator = new Promise<void>((resolve) => {
      releaseOld = resolve;
    });
    const events: VoiceRuntimeEvent[] = [];
    let runtime: LiveKitVoiceRuntime<FakeHandle>;
    runtime = new LiveKitVoiceRuntime({
      coordinator: {
        submitFinalTranscript: async (value) => {
          if (value.utteranceId === "old") {
            await oldCoordinator;
          }
          const ack = acknowledgment(value.utteranceId, value.utteranceId === "old" ? "Old response" : "New response");
          await runtime.scheduleSpeech(value.utteranceId, ack.text);
          return ack;
        },
      },
      provider: PROVIDER,
      session,
      speechHandledByCoordinator: true,
      publish: async (event) => {
        events.push(event);
      },
    });

    const oldTurn = runtime.handleFinalTranscript(input("old"));
    await flush();
    const newResult = await runtime.handleFinalTranscript(input("new"));
    releaseOld();
    const oldResult = await oldTurn;

    assert.equal(newResult.speech, "PLAYING");
    assert.equal(oldResult.speech, "SUPPRESSED");
    assert.deepEqual(session.said, ["New response"]);
    assert.equal(runtime.playback.staleResponseSuppressions, 1);
    assert.equal(events.some((event) => event.type === "STALE_RESPONSE_SUPPRESSED" && event.utteranceId === "old"), true);
  });

  it("reserves response generation at speech start so a newer turn suppresses older audio", async () => {
    let releaseOld!: (value: VoiceAcknowledgment) => void;
    const oldResponse = new Promise<VoiceAcknowledgment>((resolve) => {
      releaseOld = resolve;
    });
    const session = new FakeSession();
    const { runtime, events } = setup({
      session,
      coordinator: {
        submitFinalTranscript: () => oldResponse,
      },
    });

    await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "reserved-old" }));
    await runtime.handleManualTurn("end_turn", JSON.stringify({ utteranceId: "reserved-old" }));
    const oldTurn = runtime.handleFinalTranscript(input("reserved-old", "Create the old response"));
    await flush();
    await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "reserved-new" }));
    releaseOld(acknowledgment("reserved-old", "Old response must stay silent"));
    const oldResult = await oldTurn;

    assert.equal(oldResult.speech, "SUPPRESSED");
    assert.equal(oldResult.visualOnly, true);
    assert.deepEqual(session.said, []);
    assert.equal(events.some((event) => event.type === "STALE_RESPONSE_SUPPRESSED"
      && event.utteranceId === "reserved-old"), true);
    assert.equal(events.some((event) => event.type === "RESPONSE_READY"
      && event.utteranceId === "reserved-old"), false);
    assert.equal(events.some((event) => event.type === "PLAYBACK_STARTED"
      && event.utteranceId === "reserved-old"), false);
  });

  it("emits a visual fallback asynchronously when playout fails", async () => {
    const session = new FakeSession();
    session.waitForPlayout = async () => {
      throw new Error("provider failed");
    };
    const { runtime, events } = setup({ session });

    const result = await runtime.handleFinalTranscript(input("u3"));
    assert.equal(result.visualOnly, false);
    assert.equal(result.speech, "PLAYING");
    await flush();
    await flush();
    const fallback = events.find((event) => event.type === "FALLBACK_ACTIVATED");
    assert.equal(fallback?.data?.text, "Task received.");
    assert.equal(fallback?.data?.visualOnly, true);
    assert.equal(fallback?.data?.fallback, "VOICE_IN_VISUAL_OUT");
  });

  it("leaves long playout running without a timeout or forced cutoff", async () => {
    const session = new FakeSession();
    session.waitForPlayout = () => new Promise(() => undefined);
    const { runtime, events } = setup({ session });

    const result = await runtime.handleFinalTranscript(input("u4"));
    assert.equal(result.speech, "PLAYING");
    assert.equal(result.visualOnly, false);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(session.interruptions, []);
    assert.deepEqual(session.handles[0]?.interrupts, []);
    assert.equal(events.some((event) => event.type === "PLAYBACK_STOPPED"), false);
    assert.equal(events.some((event) => event.type === "FALLBACK_ACTIVATED"), false);
    assert.equal(events.some((event) => event.type === "RESPONSE_READY"), true);
  });

  it("ignores a stale playout failure without affecting newer playback", async () => {
    const session = new FakeSession();
    const failures: Array<(error: Error) => void> = [];
    session.waitForPlayout = () => new Promise((_resolve, reject) => {
      failures.push(reject);
    });
    const { runtime, events } = setup({ session });

    await runtime.handleFinalTranscript(input("old-playout"));
    await runtime.handleFinalTranscript(input("new-playout"));
    failures[0]!(new Error("old provider failure"));
    await flush();
    await flush();

    assert.equal(session.handles.length, 2);
    assert.deepEqual(session.handles[1]?.interrupts, []);
    assert.deepEqual(session.interruptions, []);
    assert.equal(events.some((event) => event.type === "FALLBACK_ACTIVATED"), false);
    assert.equal(events.some((event) => event.type === "PLAYBACK_STOPPED"), false);
  });

  it("suppresses an obsolete coordinator response without speaking it", async () => {
    let releaseFirst!: (value: VoiceAcknowledgment) => void;
    const firstResult = new Promise<VoiceAcknowledgment>((resolve) => {
      releaseFirst = resolve;
    });
    const session = new FakeSession();
    const { runtime, events } = setup({
      session,
      coordinator: {
        submitFinalTranscript: (value) => value.utteranceId === "old" ? firstResult : acknowledgment(value.utteranceId, "New task received."),
      },
    });

    const oldTurn = runtime.handleFinalTranscript(input("old"));
    await flush();
    const newTurn = await runtime.handleFinalTranscript(input("new"));
    releaseFirst(acknowledgment("old", "Old task received."));
    const oldResult = await oldTurn;

    assert.equal(newTurn.speech, "PLAYING");
    assert.equal(oldResult.speech, "SUPPRESSED");
    assert.equal(oldResult.visualOnly, true);
    assert.deepEqual(session.said, ["New task received."]);
    assert.equal(runtime.playback.staleResponseSuppressions, 1);
    assert.equal(events.some((event) => event.type === "STALE_RESPONSE_SUPPRESSED" && event.utteranceId === "old"), true);
  });

  it("force-stops current and queued audio on a user interruption and emits stop latency", async () => {
    const session = new FakeSession();
    const { runtime, events } = setup({ session });
    const generation = runtime.playback.beginResponse();
    const active = session.say("active");
    const queued = session.say("queued");
    runtime.playback.track(generation, active);
    runtime.playback.track(generation, queued);

    const result = await runtime.interrupt("u5");
    assert.deepEqual(active.interrupts, [true]);
    assert.deepEqual(queued.interrupts, [true]);
    assert.deepEqual(session.interruptions, [true]);
    assert.equal(result.stoppedActive, true);
    assert.equal(result.discardedQueued, 1);
    assert.deepEqual(events.map((event) => event.type), ["INTERRUPTION_DETECTED", "PLAYBACK_STOPPED"]);
    assert.equal(typeof events[1]?.data?.playbackStoppedAt, "string");
    assert.equal((events[1]?.data?.stages as { playbackStopMs: number }).playbackStopMs >= 0, true);
  });

  it("persists playback, interruption, stop, fallback, and stale events when a trace exists", () => {
    const store = new VoiceStore(":memory:");
    try {
      store.createTrace(acknowledgment("persist").trace);
      const observe = (type: VoiceRuntimeEventType, id: string, data: Record<string, unknown>) => observeVoiceRuntimeEvent(store, {
        schemaVersion: 1,
        id,
        utteranceId: "persist",
        taskId: "task-persist",
        type,
        actor: "voice-user",
        at: "2026-01-01T00:00:01.000Z",
        data,
      });
      observe("PLAYBACK_STARTED", "playback", {
        playbackStartedAt: "2026-01-01T00:00:00.500Z",
        stages: { ttsMs: 7 },
      });
      observe("INTERRUPTION_DETECTED", "interrupted", { interruptedAt: "2026-01-01T00:00:00.600Z" });
      observe("PLAYBACK_STOPPED", "stopped", {
        playbackStoppedAt: "2026-01-01T00:00:00.700Z",
        stages: { playbackStopMs: 3 },
      });
      observe("STALE_RESPONSE_SUPPRESSED", "stale", { staleResponseSuppressions: 2 });
      observe("FALLBACK_ACTIVATED", "fallback", { stages: { ttsMs: 9 } });

      const trace = store.getTrace("persist")!;
      assert.equal(trace.playbackStartedAt, "2026-01-01T00:00:00.500Z");
      assert.equal(trace.interruptedAt, "2026-01-01T00:00:00.600Z");
      assert.equal(trace.playbackStoppedAt, "2026-01-01T00:00:00.700Z");
      assert.equal(trace.staleResponseSuppressions, 2);
      assert.equal(trace.stages.ttsMs, 7);
      assert.equal(trace.stages.playbackStopMs, 3);
      assert.equal(trace.fallback, "VOICE_IN_VISUAL_OUT");
      assert.deepEqual(store.listEvents("persist").map((event) => event.type), [
        "PLAYBACK_STARTED",
        "INTERRUPTION_DETECTED",
        "PLAYBACK_STOPPED",
        "STALE_RESPONSE_SUPPRESSED",
        "FALLBACK_ACTIVATED",
      ]);
    } finally {
      store.close();
    }
  });

  it("publishes interim transcription and emits provider configuration", async () => {
    const { runtime, events, submitted } = setup();
    await runtime.start();
    await runtime.onUserInputTranscribed({ utteranceId: "u6", transcript: "Build", isFinal: false });
    await runtime.onUserInputTranscribed({ utteranceId: "u6", transcript: "Build the voice runtime", isFinal: true });

    assert.deepEqual(events.map((event) => event.type), ["PROVIDER_CONFIGURED", "TRANSCRIPT_INTERIM"]);
    assert.equal(submitted.length, 0);
  });

  it("supports manual turns and the force-interrupt RPC operation", async () => {
    const session = new FakeSession();
    const { runtime, events } = setup({ session });

    const started = JSON.parse(await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "manual-1", taskId: "task-1" })));
    assert.deepEqual(started, { status: "started", utteranceId: "manual-1" });
    const ended = JSON.parse(await runtime.handleManualTurn("end_turn"));
    assert.deepEqual(ended, { status: "committed", utteranceId: "manual-1" });
    assert.equal(runtime.consumeTurnUtteranceId("message-1"), "manual-1");

    await runtime.handleManualTurn("start_turn", JSON.stringify({ utteranceId: "manual-2" }));
    const cancelled = JSON.parse(await runtime.handleManualTurn("cancel_turn"));
    assert.deepEqual(cancelled, { status: "cancelled", utteranceId: "manual-2" });
    const interrupted = JSON.parse(await runtime.handleInterrupt(JSON.stringify({ utteranceId: "manual-2" })));
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.utteranceId, "manual-2");
    assert.deepEqual(session.commits, ["clear", "commit", "clear", "clear"]);
    assert.deepEqual(session.interruptions, [true, true]);
    assert.equal(events.some((event) => event.type === "MANUAL_TURN_STARTED"), true);
    assert.equal(events.some((event) => event.type === "ENDPOINT_DETECTED"), true);
    assert.equal(events.some((event) => event.type === "MANUAL_TURN_CANCELLED"), true);
  });
});
