import assert from "node:assert/strict";
import test from "node:test";

import { PcmVoiceActivityDetector, pcm16Wav } from "../src/voice-pcm.js";

function frame(value: number, samples = 160): Buffer {
  const audio = Buffer.alloc(samples * 2);
  for (let index = 0; index < samples; index += 1) {
    audio.writeInt16LE(value, index * 2);
  }
  return audio;
}

test("PCM16 WAV encoding preserves mono samples and the source sample rate", () => {
  const pcm = frame(-1234, 4);
  const wav = Buffer.from(pcm16Wav([pcm.subarray(0, 4), pcm.subarray(4)], 22_050));
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 16), "WAVEfmt ");
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(24), 22_050);
  assert.equal(wav.readUInt16LE(34), 16);
  assert.equal(wav.readUInt32LE(40), pcm.length);
  assert.deepEqual(wav.subarray(44), pcm);
  assert.throws(() => pcm16Wav([Buffer.alloc(3)], 48_000), /complete samples/);
});

test("energy VAD includes pre-roll and emits one ordered turn after sustained silence", async () => {
  const events: string[] = [];
  const audio: Buffer[] = [];
  let timestamp = 0;
  const detector = new PcmVoiceActivityDetector({
    sampleRate: 8_000,
    preRollMs: 40,
    minSpeechMs: 40,
    silenceMs: 60,
    createUtteranceId: () => "turn-1",
    now: () => `2026-01-01T00:00:00.${String(timestamp++).padStart(3, "0")}Z`,
    onStart: async (utteranceId) => {
      await new Promise((resolve) => setImmediate(resolve));
      events.push(`start:${utteranceId}`);
    },
    onAudio: (chunk) => {
      audio.push(Buffer.from(chunk));
      events.push("audio");
    },
    onEndpoint: (utteranceId) => {
      events.push(`end:${utteranceId}`);
    },
  });

  detector.push(Buffer.concat([frame(0), frame(0), frame(2_000), frame(2_000), frame(0), frame(0), frame(0)]));
  await detector.flush();

  assert.equal(events[0], "start:turn-1");
  assert.equal(events.at(-1), "end:turn-1");
  assert.equal(audio.length, 7);
  assert.equal(Buffer.concat(audio).length, 7 * frame(0).length);
  assert.ok(events.indexOf("audio") > events.indexOf("start:turn-1"));
});

test("VAD cancellation drops buffered audio without an endpoint", async () => {
  let endpoints = 0;
  const detector = new PcmVoiceActivityDetector({
    sampleRate: 8_000,
    minSpeechMs: 20,
    createUtteranceId: () => "cancel-me",
    onStart: () => undefined,
    onAudio: () => undefined,
    onEndpoint: () => {
      endpoints += 1;
    },
  });
  detector.push(frame(1_000));
  await detector.cancel();
  await detector.flush();
  assert.equal(endpoints, 0);
});
