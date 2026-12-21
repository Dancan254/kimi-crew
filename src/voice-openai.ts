import { ValidationError } from "./errors.js";

export interface TranscribeSpeechInput {
  audio: Uint8Array;
  contentType: string;
  filename: string;
  model: string;
  signal?: AbortSignal;
}

export interface SynthesizeSpeechInput {
  text: string;
  model: string;
  voice: string;
  signal?: AbortSignal;
}

export interface SynthesizedSpeech {
  audio: Uint8Array;
  contentType: string;
}

export interface StreamingSynthesizedSpeech {
  audio: ReadableStream<Uint8Array>;
  contentType: "audio/pcm";
  encoding: "pcm_s16le";
  sampleRate: number;
  channels: 1;
}

export interface VoiceSpeechProvider {
  transcribe(input: TranscribeSpeechInput): Promise<{ text: string }>;
  synthesize(input: SynthesizeSpeechInput): Promise<SynthesizedSpeech>;
  synthesizeStream?(input: SynthesizeSpeechInput): Promise<StreamingSynthesizedSpeech>;
}

export interface OpenAISpeechProviderOptions {
  apiKey: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
  maxAudioBytes?: number;
}

export class OpenAISpeechProvider implements VoiceSpeechProvider {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAudioBytes: number;

  constructor(options: OpenAISpeechProviderOptions) {
    if (!options.apiKey.trim()) {
      throw new ValidationError("An OpenAI API key is required for WebSocket voice");
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.maxAudioBytes = options.maxAudioBytes ?? 20 * 1024 * 1024;
  }

  async transcribe(input: TranscribeSpeechInput): Promise<{ text: string }> {
    const form = new FormData();
    const bytes = input.audio.slice();
    form.append("file", new Blob([bytes.buffer], { type: input.contentType }), input.filename);
    form.append("model", input.model);
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const response = await this.fetchImpl(`${this.baseUrl}/audio/transcriptions`, {
      method: "POST",
      headers: { authorization: `Bearer ${this.apiKey}` },
      body: form,
      signal: input.signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, input.signal]),
    });
    if (!response.ok) {
      throw new Error(`OpenAI transcription returned HTTP ${response.status}`);
    }
    const value: unknown = await response.json();
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("OpenAI transcription returned an invalid response");
    }
    const text = (value as Record<string, unknown>).text;
    if (typeof text !== "string") {
      throw new Error("OpenAI transcription returned an invalid response");
    }
    return { text };
  }

  async synthesize(input: SynthesizeSpeechInput): Promise<SynthesizedSpeech> {
    const response = await this.fetchImpl(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        voice: input.voice,
        input: input.text,
        response_format: "mp3",
      }),
      signal: speechRequestSignal(this.timeoutMs, input.signal),
    });
    if (!response.ok) {
      throw new Error(`OpenAI speech synthesis returned HTTP ${response.status}`);
    }
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > this.maxAudioBytes) {
      throw new Error("OpenAI speech response exceeds the configured audio limit");
    }
    const audio = new Uint8Array(await response.arrayBuffer());
    if (audio.byteLength > this.maxAudioBytes) {
      throw new Error("OpenAI speech response exceeds the configured audio limit");
    }
    return {
      audio,
      contentType: response.headers.get("content-type")?.split(";", 1)[0] || "audio/mpeg",
    };
  }

  async synthesizeStream(input: SynthesizeSpeechInput): Promise<StreamingSynthesizedSpeech> {
    const response = await this.fetchImpl(`${this.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${this.apiKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: input.model,
        voice: input.voice,
        input: input.text,
        response_format: "pcm",
      }),
      signal: speechRequestSignal(this.timeoutMs, input.signal),
    });
    if (!response.ok) {
      throw new Error(`OpenAI speech synthesis returned HTTP ${response.status}`);
    }
    const declaredLength = Number(response.headers.get("content-length") ?? 0);
    if (declaredLength > this.maxAudioBytes) {
      throw new Error("OpenAI speech response exceeds the configured audio limit");
    }
    if (response.body === null) {
      throw new Error("OpenAI speech synthesis returned no audio stream");
    }
    return {
      audio: boundedSpeechStream(response.body, this.maxAudioBytes),
      contentType: "audio/pcm",
      encoding: "pcm_s16le",
      sampleRate: 24_000,
      channels: 1,
    };
  }
}

function speechRequestSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal === undefined ? timeoutSignal : AbortSignal.any([timeoutSignal, signal]);
}

function boundedSpeechStream(body: ReadableStream<Uint8Array>, maxAudioBytes: number): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let bytes = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const result = await reader.read();
      if (result.done) {
        controller.close();
        return;
      }
      bytes += result.value.byteLength;
      if (bytes > maxAudioBytes) {
        await reader.cancel();
        controller.error(new Error("OpenAI speech response exceeds the configured audio limit"));
        return;
      }
      controller.enqueue(result.value);
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}
