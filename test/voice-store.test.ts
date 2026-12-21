import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ConflictError, ValidationError } from "../src/errors.js";
import type { VoiceEvent, VoiceProviderConfiguration, VoiceTrace } from "../src/voice-contracts.js";
import { VoiceStore } from "../src/voice-store.js";

const provider: VoiceProviderConfiguration = {
  livekitUrl: "wss://voice.local",
  sttProvider: "local-stt",
  sttModel: "small",
  ttsProvider: "local-tts",
  ttsModel: "voice-1",
  turnDetection: "vad",
};

function setup(t: TestContext): { filename: string; store: VoiceStore } {
  const directory = mkdtempSync(join(tmpdir(), "kimi-crew-voice-store-"));
  const filename = join(directory, "voice.sqlite");
  const store = new VoiceStore(filename);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { filename, store };
}

function trace(utteranceId: string, createdAt = "2026-01-01T00:00:00.000Z"): VoiceTrace {
  return {
    schemaVersion: 1,
    utteranceId,
    correlationId: `voice:${utteranceId}`,
    taskId: "task-1",
    actor: "operator",
    transcript: "Focus on verification",
    intent: "steer",
    speechStartedAt: createdAt,
    endpointAt: createdAt,
    finalTranscriptAt: createdAt,
    staleResponseSuppressions: 0,
    fallback: "NONE",
    provider,
    stages: {},
    createdAt,
    updatedAt: createdAt,
  };
}

function event(utteranceId: string, id: string, type: VoiceEvent["type"], at: string): VoiceEvent {
  return {
    schemaVersion: 1,
    id,
    utteranceId,
    taskId: "task-1",
    type,
    actor: "operator",
    at,
    data: { id },
  };
}

test("voice traces and ordered events are idempotent and survive reopening", (t) => {
  const { filename, store } = setup(t);
  const original = trace("utterance-1");
  assert.deepEqual(store.createTrace(original, "wifi"), original);
  assert.deepEqual(store.createTrace(original, "wifi"), original);
  assert.throws(() => store.createTrace({ ...original, transcript: "Different" }), ConflictError);

  const final = event("utterance-1", "event-final", "TRANSCRIPT_FINAL", "2026-01-01T00:00:00.100Z");
  const submitted = event("utterance-1", "event-steering", "STEERING_SUBMITTED", "2026-01-01T00:00:00.200Z");
  assert.deepEqual(store.appendEvent(final), final);
  assert.deepEqual(store.appendEvent(final), final);
  store.appendEvent(submitted);
  assert.deepEqual(store.listEvents("utterance-1").map((item) => item.id), ["event-final", "event-steering"]);
  assert.throws(() => store.appendEvent({ ...final, type: "ERROR" }), ConflictError);
  assert.throws(() => store.appendEvent(event("missing", "event-missing", "ERROR", final.at)), ValidationError);

  const updated = store.updateTrace({ ...original, responseAt: submitted.at, updatedAt: submitted.at });
  assert.equal(updated.responseAt, submitted.at);
  store.close();
  const reopened = new VoiceStore(filename);
  t.after(() => reopened.close());
  assert.deepEqual(reopened.getTrace("utterance-1"), updated);
  assert.deepEqual(reopened.listEvents("utterance-1").map((item) => item.id), ["event-final", "event-steering"]);
});

test("stage recording accepts timestamps and durations and updates the trace", (t) => {
  const { store } = setup(t);
  store.createTrace(trace("utterance-stages"));
  const started = store.recordStage("utterance-stages", "steeringSubmittedAt", "2026-01-01T00:00:00.100Z");
  assert.equal(started.steeringSubmittedAt, "2026-01-01T00:00:00.100Z");
  const accepted = store.recordStageTimestamps("utterance-stages", {
    steeringAcceptedAt: "2026-01-01T00:00:00.175Z",
  }, {
    steeringMs: 75,
    responseMs: 20,
  }, "2026-01-01T00:00:00.195Z");
  assert.equal(accepted.stages.steeringMs, 75);
  assert.equal(accepted.stages.responseMs, 20);
  assert.equal(store.recordStage("utterance-stages", "ttsMs", 42).stages.ttsMs, 42);
  assert.throws(() => store.recordStage("utterance-stages", "ttsMs", -1), ValidationError);
});

test("latency reports use nearest-rank p50 and p95 with provider and network dimensions", (t) => {
  const { store } = setup(t);
  const durations = [100, 200, 300, 400];
  for (const [index, duration] of durations.entries()) {
    const utteranceId = `utterance-${index}`;
    store.createTrace(trace(utteranceId, `2026-01-01T00:00:0${index}.000Z`), index === 3 ? "cellular" : "wifi");
    store.recordStageTimestamps(utteranceId, {}, {
      endpointingMs: duration,
      transcriptionMs: duration + 10,
      steeringMs: duration + 20,
      responseMs: duration + 30,
      endToEndAcknowledgmentMs: duration + 40,
      ttsMs: duration + 50,
      playbackStopMs: duration + 60,
    });
  }
  store.createTrace(trace("utterance-partial", "2026-01-01T00:00:05.000Z"), "offline");
  store.recordStage("utterance-partial", "endpointingMs", 50);

  const all = store.latencyReport(provider);
  assert.equal(all.sampleSize, 5);
  assert.equal(all.percentiles.endpointingMs.sampleSize, 5);
  assert.equal(all.percentiles.endpointingMs.p50, 200);
  assert.equal(all.percentiles.endpointingMs.p95, 400);
  assert.equal(all.percentiles.ttsMs.sampleSize, 4);
  assert.equal(all.percentiles.ttsMs.p50, 250);
  assert.equal(all.percentiles.playbackStopMs.sampleSize, 4);
  assert.equal(all.percentiles.playbackStopMs.p95, 460);

  const wifi = store.getLatencyReport({ provider, network: "wifi" });
  assert.equal(wifi.sampleSize, 3);
  assert.equal(wifi.network, "wifi");
  assert.equal(wifi.percentiles.endpointingMs.sampleSize, 3);
  assert.equal(wifi.percentiles.endpointingMs.p50, 200);
  assert.equal(wifi.percentiles.endpointingMs.p95, 300);
  assert.deepEqual(wifi.provider, provider);

  const other = store.latencyReport({ ...provider, sttModel: "other" });
  assert.equal(other.sampleSize, 0);
  assert.deepEqual(other.percentiles.endpointingMs, { sampleSize: 0 });
});
