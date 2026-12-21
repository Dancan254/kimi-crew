import assert from "node:assert/strict";
import test from "node:test";
import { RoomServiceClient } from "livekit-server-sdk";

const enabled = process.env.KIMI_CREW_VOICE_LIVE_TEST === "1";
const speechSkip = enabled && process.env.OPENAI_API_KEY?.trim()
  ? false
  : "Set KIMI_CREW_VOICE_LIVE_TEST=1 and OPENAI_API_KEY to run speech-provider integration";
const livekitSkip = enabled
  && (process.env.LIVEKIT_API_KEY ?? process.env.LIVEKIT_KEY)
  && (process.env.LIVEKIT_API_SECRET ?? process.env.LIVEKIT_SECRET)
  && process.env.LIVEKIT_URL
  ? false
  : "Set KIMI_CREW_VOICE_LIVE_TEST=1 and LiveKit credentials to run room integration";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required for live voice integration tests`);
  return value;
}

test("OpenAI TTS output can be transcribed by the configured STT provider", { skip: speechSkip }, async () => {
  const apiKey = required("OPENAI_API_KEY");
  const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/$/, "");
  const ttsModel = process.env.OPENAI_TTS_MODEL ?? "gpt-4o-mini-tts";
  const sttModel = process.env.OPENAI_STT_MODEL ?? "gpt-4o-mini-transcribe";
  const speech = await fetch(`${baseUrl}/audio/speech`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({ model: ttsModel, voice: process.env.OPENAI_TTS_VOICE ?? "alloy", input: "Kimi Crew voice integration check" }),
  });
  assert.equal(speech.ok, true, `TTS returned HTTP ${speech.status}`);
  const audio = await speech.arrayBuffer();
  assert.ok(audio.byteLength > 1_000);

  const form = new FormData();
  form.append("file", new Blob([audio], { type: "audio/mpeg" }), "voice-check.mp3");
  form.append("model", sttModel);
  const transcript = await fetch(`${baseUrl}/audio/transcriptions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}` },
    body: form,
  });
  assert.equal(transcript.ok, true, `STT returned HTTP ${transcript.status}`);
  const result = await transcript.json() as { text?: string };
  assert.match(result.text ?? "", /kimi|crew|voice|integration/i);
});

test("LiveKit accepts and cleans up a disposable voice room", { skip: livekitSkip }, async () => {
  const apiKey = process.env.LIVEKIT_API_KEY ?? process.env.LIVEKIT_KEY;
  const apiSecret = process.env.LIVEKIT_API_SECRET ?? process.env.LIVEKIT_SECRET;
  if (!apiKey || !apiSecret) throw new Error("LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required");
  const service = new RoomServiceClient(required("LIVEKIT_URL"), apiKey, apiSecret);
  const name = `kimi-crew-integration-${crypto.randomUUID()}`;
  try {
    const room = await service.createRoom({ name, emptyTimeout: 60, maxParticipants: 2 });
    assert.equal(room.name, name);
  } finally {
    await service.deleteRoom(name);
  }
});
