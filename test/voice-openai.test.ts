import assert from "node:assert/strict";
import test from "node:test";

import { OpenAISpeechProvider } from "../src/voice-openai.js";

test("OpenAI speech adapter sends authenticated multipart STT and JSON TTS requests", async () => {
  const calls: { url: string; init: RequestInit | undefined }[] = [];
  const provider = new OpenAISpeechProvider({
    apiKey: "speech-secret",
    baseUrl: "https://speech.example/v1/",
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).endsWith("/transcriptions")) {
        return Response.json({ text: "Fix the allocation race" });
      }
      return new Response(Uint8Array.from([1, 2, 3, 4]), { headers: { "content-type": "audio/mpeg" } });
    },
  });

  const transcript = await provider.transcribe({
    audio: Uint8Array.from([1, 2, 3]),
    contentType: "audio/wav",
    filename: "turn.wav",
    model: "stt-test",
  });
  const speech = await provider.synthesize({ text: "Task created", model: "tts-test", voice: "alloy" });

  assert.equal(transcript.text, "Fix the allocation race");
  assert.deepEqual([...speech.audio], [1, 2, 3, 4]);
  assert.equal(speech.contentType, "audio/mpeg");
  assert.deepEqual(calls.map((call) => call.url), [
    "https://speech.example/v1/audio/transcriptions",
    "https://speech.example/v1/audio/speech",
  ]);
  for (const call of calls) {
    const headers = new Headers(call.init?.headers);
    assert.equal(headers.get("authorization"), "Bearer speech-secret");
  }
  const form = calls[0]?.init?.body as FormData;
  assert.equal(form.get("model"), "stt-test");
  assert.equal((form.get("file") as File).name, "turn.wav");
  const tts = JSON.parse(String(calls[1]?.init?.body)) as Record<string, unknown>;
  assert.deepEqual(tts, { model: "tts-test", voice: "alloy", input: "Task created", response_format: "mp3" });
});

test("OpenAI transcription propagates caller cancellation to the fetch signal", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const provider = new OpenAISpeechProvider({
    apiKey: "secret",
    fetch: async (_url, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        if (requestSignal?.aborted) {
          reject(requestSignal.reason);
          return;
        }
        requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
      });
    },
  });

  const pending = provider.transcribe({
    audio: Uint8Array.from([1, 2]),
    contentType: "audio/wav",
    filename: "cancel.wav",
    model: "stt-test",
    signal: controller.signal,
  });
  controller.abort(new Error("caller cancelled"));
  await assert.rejects(pending, /caller cancelled/);
  assert.equal(requestSignal?.aborted, true);
});

test("OpenAI streaming synthesis requests PCM and exposes the body before completion", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let request: RequestInit | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      value.enqueue(Uint8Array.from([1, 2, 3, 4]));
    },
  });
  const provider = new OpenAISpeechProvider({
    apiKey: "secret",
    fetch: async (_url, init) => {
      request = init;
      return new Response(body, { headers: { "content-type": "audio/pcm" } });
    },
  });

  const result = await provider.synthesizeStream({ text: "hello", model: "tts", voice: "alloy" });
  const reader = result.audio.getReader();
  const first = await reader.read();
  assert.deepEqual([...first.value!], [1, 2, 3, 4]);
  assert.equal(first.done, false);
  assert.equal(result.contentType, "audio/pcm");
  assert.equal(result.encoding, "pcm_s16le");
  assert.equal(result.sampleRate, 24_000);
  assert.equal(result.channels, 1);
  assert.equal(JSON.parse(String(request?.body)).response_format, "pcm");
  controller.close();
  assert.equal((await reader.read()).done, true);
});

test("OpenAI streaming synthesis propagates caller cancellation", async () => {
  const controller = new AbortController();
  let requestSignal: AbortSignal | undefined;
  const provider = new OpenAISpeechProvider({
    apiKey: "secret",
    fetch: async (_url, init) => {
      requestSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        requestSignal?.addEventListener("abort", () => reject(requestSignal?.reason), { once: true });
      });
    },
  });

  const pending = provider.synthesizeStream({
    text: "hello",
    model: "tts",
    voice: "alloy",
    signal: controller.signal,
  });
  controller.abort(new Error("playback interrupted"));
  await assert.rejects(pending, /playback interrupted/);
  assert.equal(requestSignal?.aborted, true);
});

test("OpenAI streaming synthesis enforces its request deadline", async () => {
  const provider = new OpenAISpeechProvider({
    apiKey: "secret",
    timeoutMs: 5,
    fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    }),
  });

  const keepAlive = setTimeout(() => undefined, 30);
  try {
    await assert.rejects(
      provider.synthesizeStream({ text: "hello", model: "tts", voice: "alloy" }),
      (error: Error) => error.name === "TimeoutError",
    );
  } finally {
    clearTimeout(keepAlive);
  }
});

test("OpenAI speech adapter bounds responses and does not leak provider bodies", async () => {
  const provider = new OpenAISpeechProvider({
    apiKey: "secret",
    maxAudioBytes: 3,
    fetch: async () => new Response("provider secret details", { status: 429 }),
  });
  await assert.rejects(
    provider.synthesize({ text: "hello", model: "tts", voice: "alloy" }),
    (error: Error) => error.message === "OpenAI speech synthesis returned HTTP 429" && !error.message.includes("provider secret"),
  );

  const large = new OpenAISpeechProvider({
    apiKey: "secret",
    maxAudioBytes: 3,
    fetch: async () => new Response(Uint8Array.from([1, 2, 3, 4])),
  });
  await assert.rejects(
    large.synthesize({ text: "hello", model: "tts", voice: "alloy" }),
    /exceeds the configured audio limit/,
  );
});
