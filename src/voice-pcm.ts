import { ValidationError } from "./errors.js";

export function pcm16Wav(chunks: readonly Uint8Array[], sampleRate: number): Uint8Array {
  validateSampleRate(sampleRate);
  const pcmLength = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  if (pcmLength % 2 !== 0 || pcmLength > 0xffff_ffff - 36) {
    throw new ValidationError("PCM16 audio must contain complete samples and fit in a WAV file");
  }
  const wav = Buffer.allocUnsafe(44 + pcmLength);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + pcmLength, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcmLength, 40);
  let offset = 44;
  for (const chunk of chunks) {
    wav.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return wav;
}

export interface PcmVoiceActivityDetectorOptions {
  sampleRate: number;
  threshold?: number;
  frameMs?: number;
  preRollMs?: number;
  minSpeechMs?: number;
  silenceMs?: number;
  maxTurnMs?: number;
  now?: () => string;
  onStart(utteranceId: string, speechStartedAt: string): void | Promise<void>;
  onAudio(chunk: Uint8Array): void;
  onEndpoint(utteranceId: string, endpointAt: string): void | Promise<void>;
  onError?(error: unknown): void;
  createUtteranceId(): string;
}

export class PcmVoiceActivityDetector {
  private readonly sampleRate: number;
  private readonly threshold: number;
  private readonly frameBytes: number;
  private readonly frameMs: number;
  private readonly preRollFrames: number;
  private readonly minSpeechFrames: number;
  private readonly silenceFrames: number;
  private readonly maxTurnFrames: number;
  private readonly now: () => string;
  private pending = Buffer.alloc(0);
  private recent: Buffer[] = [];
  private candidate: Buffer[] = [];
  private turnFrames = 0;
  private quietFrames = 0;
  private speechStartedAt = "";
  private utteranceId: string | undefined;
  private operations: Promise<void> = Promise.resolve();
  private generation = 0;

  constructor(private readonly options: PcmVoiceActivityDetectorOptions) {
    validateSampleRate(options.sampleRate);
    this.sampleRate = options.sampleRate;
    this.threshold = options.threshold ?? 500;
    this.frameMs = options.frameMs ?? 20;
    this.frameBytes = Math.floor(this.sampleRate * this.frameMs / 1_000) * 2;
    this.preRollFrames = frames(options.preRollMs ?? 200, this.frameMs);
    this.minSpeechFrames = Math.max(1, frames(options.minSpeechMs ?? 120, this.frameMs));
    this.silenceFrames = Math.max(1, frames(options.silenceMs ?? 600, this.frameMs));
    this.maxTurnFrames = Math.max(this.minSpeechFrames, frames(options.maxTurnMs ?? 30_000, this.frameMs));
    this.now = options.now ?? (() => new Date().toISOString());
  }

  get activeUtteranceId(): string | undefined {
    return this.utteranceId;
  }

  push(chunk: Uint8Array): void {
    this.pending = Buffer.concat([this.pending, chunk]);
    while (this.pending.byteLength >= this.frameBytes) {
      const frame = this.pending.subarray(0, this.frameBytes);
      this.pending = this.pending.subarray(this.frameBytes);
      this.processFrame(frame);
    }
  }

  async flush(): Promise<void> {
    this.pending = Buffer.alloc(0);
    if (this.utteranceId !== undefined) {
      this.finish();
    }
    await this.operations;
    this.recent = [];
    this.candidate = [];
  }

  async cancel(): Promise<void> {
    this.generation += 1;
    this.utteranceId = undefined;
    this.pending = Buffer.alloc(0);
    this.recent = [];
    this.candidate = [];
    this.turnFrames = 0;
    this.quietFrames = 0;
    await this.operations;
  }

  private processFrame(frame: Buffer): void {
    if (this.utteranceId !== undefined) {
      this.enqueue(() => {
        this.options.onAudio(frame);
      });
      this.turnFrames += 1;
      this.quietFrames = rms(frame) < this.threshold ? this.quietFrames + 1 : 0;
      if (this.quietFrames >= this.silenceFrames || this.turnFrames >= this.maxTurnFrames) {
        this.finish();
      }
      return;
    }

    if (rms(frame) >= this.threshold) {
      this.candidate.push(frame);
      if (this.candidate.length >= this.minSpeechFrames) {
        const audio = [...this.recent, ...this.candidate];
        this.utteranceId = this.options.createUtteranceId();
        this.speechStartedAt = this.now();
        this.turnFrames = this.candidate.length;
        this.quietFrames = 0;
        this.recent = [];
        this.candidate = [];
        const utteranceId = this.utteranceId;
        this.enqueue(async () => {
          await this.options.onStart(utteranceId, this.speechStartedAt);
          for (const item of audio) {
            this.options.onAudio(item);
          }
        });
      }
      return;
    }

    this.candidate = [];
    this.recent.push(frame);
    if (this.recent.length > this.preRollFrames) {
      this.recent.shift();
    }
  }

  private finish(): void {
    const utteranceId = this.utteranceId;
    if (utteranceId === undefined) {
      return;
    }
    this.utteranceId = undefined;
    this.turnFrames = 0;
    this.quietFrames = 0;
    this.enqueue(() => this.options.onEndpoint(utteranceId, this.now()));
  }

  private enqueue(operation: () => void | Promise<void>): void {
    const generation = this.generation;
    this.operations = this.operations.then(async () => {
      if (generation === this.generation) {
        await operation();
      }
    }).catch((error: unknown) => {
      this.options.onError?.(error);
    });
  }
}

function rms(frame: Buffer): number {
  let squares = 0;
  for (let offset = 0; offset < frame.byteLength; offset += 2) {
    const sample = frame.readInt16LE(offset);
    squares += sample * sample;
  }
  return Math.sqrt(squares / (frame.byteLength / 2));
}

function frames(durationMs: number, frameMs: number): number {
  return Math.max(1, Math.ceil(durationMs / frameMs));
}

function validateSampleRate(sampleRate: number): void {
  if (!Number.isInteger(sampleRate) || sampleRate < 8_000 || sampleRate > 96_000) {
    throw new ValidationError("PCM16 sampleRate must be an integer between 8000 and 96000");
  }
}
