import { randomUUID } from "node:crypto";

import { PlaybackController, type PlaybackInterruption, type PlaybackSpeechHandle } from "./voice-playback.js";
import type {
  SubmitVoiceTranscriptInput,
  VoiceAcknowledgment,
  VoiceEvent,
  VoiceEventType,
  VoiceLatencyStages,
  VoiceProviderConfiguration,
  VoiceTrace,
} from "./voice-contracts.js";

export const VOICE_TEXT_TOPIC = "kimi-crew.voice.text";
export const MANUAL_TURN_METHODS = ["start_turn", "end_turn", "cancel_turn"] as const;
export const VOICE_RPC_METHODS = [...MANUAL_TURN_METHODS, "interrupt", "select_task", "clear_task"] as const;
export type ManualTurnMethod = (typeof MANUAL_TURN_METHODS)[number];
export type VoiceRpcMethod = (typeof VOICE_RPC_METHODS)[number];

export interface VoiceTranscriptCoordinator {
  submitFinalTranscript(input: SubmitVoiceTranscriptInput): VoiceAcknowledgment | Promise<VoiceAcknowledgment>;
}

export interface VoiceSpeechSession<H extends PlaybackSpeechHandle> {
  say(text: string, context?: { utteranceId: string; generation: number }): H;
  interrupt(options: { force: boolean }): unknown;
  waitForPlayout?(handle: H): Promise<unknown>;
  commitUserTurn?(): void;
  clearUserTurn?(): void;
  reportsPlaybackStart?: boolean;
}

export type VoiceRuntimeEventType = VoiceEventType | "PROVIDER_CONFIGURED" | "MANUAL_TURN_STARTED" | "MANUAL_TURN_CANCELLED";

export interface VoiceRuntimeEvent {
  schemaVersion: 1;
  id: string;
  utteranceId: string;
  taskId?: string;
  type: VoiceRuntimeEventType;
  actor: string;
  at: string;
  generation?: number;
  data?: Record<string, unknown>;
}

export interface TranscribedUserInput {
  utteranceId: string;
  transcript: string;
  isFinal: boolean;
  createdAt?: number;
  taskId?: string;
}

export type SpeechOutputStatus = "DISABLED" | "PLAYING" | "COMPLETED" | "FAILED" | "SUPPRESSED";

export interface VoiceTurnResult {
  acknowledgment: VoiceAcknowledgment;
  text: string;
  visualOnly: boolean;
  speech: SpeechOutputStatus;
  generation: number;
}

export interface LiveKitVoiceRuntimeOptions<H extends PlaybackSpeechHandle> {
  coordinator: VoiceTranscriptCoordinator;
  provider: VoiceProviderConfiguration;
  publish(event: VoiceRuntimeEvent): Promise<void>;
  session?: VoiceSpeechSession<H>;
  playback?: PlaybackController<H>;
  actor?: string;
  speechHandledByCoordinator?: boolean;
  activeTaskId?: string;
  now?: () => number;
  createId?: () => string;
  observe?(event: VoiceRuntimeEvent): void;
}

interface PendingSpeech<H extends PlaybackSpeechHandle> {
  generation: number;
  text: string;
  taskId?: string;
  ttsStartedAt?: string;
  playbackStartedAt?: string;
  handle?: H;
  status?: SpeechOutputStatus;
  monitorStarted: boolean;
}

export interface VoiceRuntimeStore {
  getTrace(utteranceId: string): VoiceTrace | undefined;
  updateTrace(trace: VoiceTrace): VoiceTrace;
  appendEvent(event: VoiceEvent): VoiceEvent;
  recordStageTimestamps(
    utteranceId: string,
    timestamps: Partial<Pick<VoiceTrace, "interruptedAt" | "playbackStartedAt" | "playbackStoppedAt">>,
    stages?: Partial<VoiceLatencyStages>,
    at?: string,
  ): VoiceTrace;
}

export class LiveKitVoiceRuntime<H extends PlaybackSpeechHandle = PlaybackSpeechHandle> {
  readonly playback: PlaybackController<H>;
  readonly provider: VoiceProviderConfiguration;

  private readonly coordinator: VoiceTranscriptCoordinator;
  private readonly publishEvent: (event: VoiceRuntimeEvent) => Promise<void>;
  private readonly session: VoiceSpeechSession<H> | undefined;
  private readonly speechHandledByCoordinator: boolean;
  private readonly now: () => number;
  private readonly createId: () => string;
  private readonly observe: ((event: VoiceRuntimeEvent) => void) | undefined;
  private readonly responseGenerations = new Map<string, number>();
  private readonly pendingSpeech = new Map<string, PendingSpeech<H>>();
  private readonly reportedErrors = new Set<string>();
  private actor: string;
  private activeTaskId: string | undefined;
  private taskSelectionRevision = 0;
  private activeUtteranceId = "runtime";
  private manualUtteranceId: string | undefined;
  private completedManualUtteranceId: string | undefined;

  constructor(options: LiveKitVoiceRuntimeOptions<H>) {
    this.coordinator = options.coordinator;
    this.provider = options.provider;
    this.publishEvent = options.publish;
    this.session = options.session;
    this.playback = options.playback ?? new PlaybackController<H>({ ...(options.now === undefined ? {} : { now: options.now }) });
    this.actor = options.actor ?? "voice";
    this.activeTaskId = options.activeTaskId?.trim() || undefined;
    this.speechHandledByCoordinator = options.speechHandledByCoordinator ?? false;
    this.now = options.now ?? Date.now;
    this.createId = options.createId ?? randomUUID;
    this.observe = options.observe;
  }

  getActiveTaskId(): string | undefined {
    return this.activeTaskId;
  }

  get currentTaskId(): string | undefined {
    return this.getActiveTaskId();
  }

  setActor(actor: string): void {
    const normalized = actor.trim();
    if (normalized) {
      this.actor = normalized;
    }
  }

  setActiveTaskId(taskId: string): void {
    const normalized = taskId.trim();
    if (normalized && normalized !== this.activeTaskId) {
      this.activeTaskId = normalized;
      this.taskSelectionRevision += 1;
    }
  }

  clearActiveTaskId(): void {
    if (this.activeTaskId !== undefined) {
      this.activeTaskId = undefined;
      this.taskSelectionRevision += 1;
    }
  }

  async start(): Promise<void> {
    await this.emit("PROVIDER_CONFIGURED", "runtime", {
      provider: this.provider,
      configuredAt: this.timestamp(),
    });
  }

  async onUserInputTranscribed(input: TranscribedUserInput): Promise<void> {
    this.activeUtteranceId = input.utteranceId;
    if (input.isFinal) {
      return;
    }
    const taskId = input.taskId?.trim() || this.activeTaskId;
    await this.emit("TRANSCRIPT_INTERIM", input.utteranceId, {
      transcript: input.transcript,
      createdAt: input.createdAt === undefined ? this.timestamp() : new Date(input.createdAt).toISOString(),
      provider: this.provider,
      ...(taskId === undefined ? {} : { taskId }),
    }, taskId);
  }

  consumeTurnUtteranceId(fallback: string): string {
    const utteranceId = this.completedManualUtteranceId ?? fallback;
    this.completedManualUtteranceId = undefined;
    return utteranceId;
  }

  async scheduleSpeech(utteranceId: string, text: string): Promise<SpeechOutputStatus> {
    const generation = this.responseGenerations.get(utteranceId);
    if (generation === undefined || this.session === undefined) {
      return "DISABLED";
    }
    const pending = this.pendingSpeech.get(utteranceId) ?? {
      generation,
      text,
      monitorStarted: false,
      ...(this.activeTaskId === undefined ? {} : { taskId: this.activeTaskId }),
    };
    pending.text = text;
    this.pendingSpeech.set(utteranceId, pending);
    const ttsStartedAt = this.timestamp();
    pending.ttsStartedAt = ttsStartedAt;
    await this.emit("TTS_STARTED", utteranceId, {
      ttsStartedAt,
      provider: this.provider,
    }, pending.taskId, generation);

    try {
      const submission = this.playback.submit(generation, text, (value) => this.session!.say(value, {
        utteranceId,
        generation,
      }));
      if (!submission.accepted || submission.handle === undefined) {
        pending.status = "SUPPRESSED";
        await this.emitStale(utteranceId, pending.taskId, generation);
        return "SUPPRESSED";
      }
      pending.handle = submission.handle;
      pending.status = "PLAYING";
    } catch (error) {
      pending.status = "FAILED";
      await this.emitPlaybackFallback(utteranceId, pending, error);
      return "FAILED";
    }

    if (!this.session?.reportsPlaybackStart) {
      const playbackStartedAt = this.timestamp();
      pending.playbackStartedAt = playbackStartedAt;
      await this.emit("PLAYBACK_STARTED", utteranceId, {
        playbackStartedAt,
        ttsStartedAt,
        stages: { ttsMs: elapsedMs(ttsStartedAt, playbackStartedAt) },
        provider: this.provider,
      }, pending.taskId, generation);
    }
    return "PLAYING";
  }

  async handlePlaybackStarted(utteranceId: string, generation: number): Promise<void> {
    const pending = this.pendingSpeech.get(utteranceId);
    if (pending?.generation !== generation || pending.playbackStartedAt !== undefined || !this.playback.isCurrent(generation)) {
      return;
    }
    const playbackStartedAt = this.timestamp();
    pending.playbackStartedAt = playbackStartedAt;
    await this.emit("PLAYBACK_STARTED", utteranceId, {
      playbackStartedAt,
      ttsStartedAt: pending.ttsStartedAt,
      stages: pending.ttsStartedAt === undefined ? {} : { ttsMs: elapsedMs(pending.ttsStartedAt, playbackStartedAt) },
      provider: this.provider,
    }, pending.taskId, generation);
  }

  async handleFinalTranscript(input: SubmitVoiceTranscriptInput): Promise<VoiceTurnResult> {
    const transcript = input.transcript.trim();
    if (!transcript) {
      throw new Error("transcript must not be empty");
    }
    const generation = this.responseGenerations.get(input.utteranceId) ?? this.playback.beginResponse();
    this.activeUtteranceId = input.utteranceId;
    this.responseGenerations.set(input.utteranceId, generation);
    const taskId = input.taskId?.trim() || this.activeTaskId;
    const selectionRevision = this.taskSelectionRevision;
    const effectiveInput: SubmitVoiceTranscriptInput = { ...input, transcript };
    if (taskId === undefined) {
      delete effectiveInput.taskId;
    } else {
      effectiveInput.taskId = taskId;
    }
    this.pendingSpeech.set(input.utteranceId, {
      generation,
      text: "",
      monitorStarted: false,
      ...(taskId === undefined ? {} : { taskId }),
    });
    const finalTranscriptAt = this.timestamp();

    await this.emit("TRANSCRIPT_FINAL", input.utteranceId, {
      transcript,
      speechStartedAt: input.speechStartedAt,
      endpointAt: input.endpointAt,
      transcriptionStartedAt: input.transcriptionStartedAt,
      finalTranscriptAt,
      provider: input.provider,
    }, taskId, generation);

    const steeringSubmittedAt = this.timestamp();
    let acknowledgment: VoiceAcknowledgment;
    try {
      acknowledgment = await this.coordinator.submitFinalTranscript(effectiveInput);
    } catch (error) {
      await this.reportError(input.utteranceId, error, taskId, generation);
      throw error;
    }
    const responseAt = this.timestamp();
    const text = acknowledgment.text.trim() || "Received.";
    const acknowledgedTaskId = acknowledgment.taskId.trim();
    if (acknowledgedTaskId && acknowledgment.intent === "task" && selectionRevision === this.taskSelectionRevision) {
      this.activeTaskId = acknowledgedTaskId;
    }
    const responseTaskId = acknowledgedTaskId || taskId;
    const pending = this.pendingSpeech.get(input.utteranceId);
    if (pending !== undefined) {
      pending.text = text;
      if (responseTaskId !== undefined) {
        pending.taskId = responseTaskId;
      }
    }

    if (!this.playback.isCurrent(generation)) {
      await this.suppress(input.utteranceId, text, generation, acknowledgedTaskId);
      return { acknowledgment, text, visualOnly: true, speech: "SUPPRESSED", generation };
    }

    await this.emit("RESPONSE_READY", input.utteranceId, {
      text,
      intent: acknowledgment.intent,
      visualOnly: acknowledgment.visualOnly || this.session === undefined,
      steeringSubmittedAt,
      steeringAcceptedAt: responseAt,
      responseAt,
      provider: input.provider,
      stages: {
        steeringMs: elapsedMs(steeringSubmittedAt, responseAt),
        endToEndAcknowledgmentMs: elapsedMs(input.endpointAt, responseAt),
      },
    }, acknowledgedTaskId, generation);
    if (this.speechHandledByCoordinator) {
      if (pending?.status === "SUPPRESSED") {
        return { acknowledgment, text, visualOnly: true, speech: "SUPPRESSED", generation };
      }
      if (acknowledgment.visualOnly) {
        if (this.provider.ttsProvider !== undefined && this.session !== undefined) {
          await this.interrupt(input.utteranceId, "tts_fallback");
        }
        return {
          acknowledgment,
          text,
          visualOnly: true,
          speech: this.provider.ttsProvider === undefined ? "DISABLED" : "FAILED",
          generation,
        };
      }
      if (pending?.handle !== undefined) {
        this.monitorPlayout(input.utteranceId, pending);
      }
      const failed = pending?.status === "FAILED";
      return { acknowledgment, text, visualOnly: failed, speech: failed ? "FAILED" : "PLAYING", generation };
    }

    if (this.session === undefined) {
      this.clearSpeech(input.utteranceId, generation);
      return { acknowledgment, text, visualOnly: true, speech: "DISABLED", generation };
    }

    const speech = await this.scheduleSpeech(input.utteranceId, text);
    if (speech === "SUPPRESSED") {
      await this.playback.discard(generation);
      return { acknowledgment, text, visualOnly: true, speech, generation };
    }
    if (speech === "FAILED") {
      return { acknowledgment, text, visualOnly: true, speech, generation };
    }
    if (pending?.handle !== undefined) {
      this.monitorPlayout(input.utteranceId, pending);
    }
    return { acknowledgment, text, visualOnly: false, speech: "PLAYING", generation };
  }

  async interrupt(utteranceId = this.activeUtteranceId, source = "user"): Promise<PlaybackInterruption> {
    const interruptedAt = this.timestamp();
    const playbackStop = this.playback.interrupt();
    const sessionStop = this.session === undefined
      ? Promise.resolve(undefined)
      : Promise.allSettled([(async () => this.session!.interrupt({ force: true }))()]);
    await this.emit("INTERRUPTION_DETECTED", utteranceId, {
      source,
      interruptedAt,
      provider: this.provider,
    }, this.activeTaskId);

    const [playbackResult, sessionResult] = await Promise.all([playbackStop, sessionStop]);
    const stoppedAt = this.now();
    const sessionErrors = (sessionResult ?? []).flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    const errors = [...playbackResult.errors, ...sessionErrors];
    const stoppedAtMs = Math.max(playbackResult.stoppedAt, stoppedAt);
    const result: PlaybackInterruption = {
      ...playbackResult,
      interruptedAt: Date.parse(interruptedAt),
      stoppedAt: stoppedAtMs,
      playbackStopMs: Math.max(0, stoppedAtMs - Date.parse(interruptedAt)),
      errors,
    };
    await this.emit("PLAYBACK_STOPPED", utteranceId, {
      interruptedAt,
      playbackStoppedAt: new Date(result.stoppedAt).toISOString(),
      stages: { playbackStopMs: result.playbackStopMs },
      stoppedActive: result.stoppedActive,
      discardedQueued: result.discardedQueued,
      stopErrorCount: errors.length,
      provider: this.provider,
    }, this.activeTaskId);
    return result;
  }

  async handleInterrupt(payload = ""): Promise<string> {
    const details = parseManualTurnPayload(payload);
    const utteranceId = details.utteranceId ?? this.activeUtteranceId;
    const result = await this.interrupt(utteranceId, "rpc");
    return JSON.stringify({
      status: "interrupted",
      utteranceId,
      playbackStopMs: result.playbackStopMs,
    });
  }

  async handleManualTurn(method: ManualTurnMethod, payload = ""): Promise<string> {
    const details = parseManualTurnPayload(payload);
    if (details.taskId !== undefined) {
      this.setActiveTaskId(details.taskId);
    }
    switch (method) {
      case "start_turn": {
        if (this.manualUtteranceId !== undefined) {
          throw new Error("A manual turn is already active");
        }
        if (this.session?.clearUserTurn === undefined) {
          throw new Error("Manual turns are not available");
        }
        const utteranceId = details.utteranceId ?? this.createId();
        const generation = this.playback.beginResponse();
        this.responseGenerations.set(utteranceId, generation);
        this.manualUtteranceId = utteranceId;
        this.completedManualUtteranceId = undefined;
        this.activeUtteranceId = utteranceId;
        this.session.clearUserTurn();
        await this.emit("MANUAL_TURN_STARTED", utteranceId, {
          speechStartedAt: this.timestamp(),
          provider: this.provider,
        }, details.taskId ?? this.activeTaskId);
        return JSON.stringify({ status: "started", utteranceId });
      }
      case "end_turn": {
        const utteranceId = this.manualUtteranceId;
        if (utteranceId === undefined || this.session?.commitUserTurn === undefined) {
          throw new Error("No manual turn is active");
        }
        this.manualUtteranceId = undefined;
        this.completedManualUtteranceId = utteranceId;
        this.session.commitUserTurn();
        await this.emit("ENDPOINT_DETECTED", utteranceId, {
          endpointAt: this.timestamp(),
          provider: this.provider,
        }, details.taskId ?? this.activeTaskId);
        return JSON.stringify({ status: "committed", utteranceId });
      }
      case "cancel_turn": {
        const utteranceId = this.manualUtteranceId ?? details.utteranceId ?? this.activeUtteranceId;
        this.manualUtteranceId = undefined;
        this.completedManualUtteranceId = undefined;
        this.session?.clearUserTurn?.();
        await this.interrupt(utteranceId, "cancel_turn");
        await this.emit("MANUAL_TURN_CANCELLED", utteranceId, { provider: this.provider }, details.taskId ?? this.activeTaskId);
        return JSON.stringify({ status: "cancelled", utteranceId });
      }
    }
  }

  async reportError(utteranceId: string, error: unknown, taskId = this.activeTaskId, generation?: number): Promise<void> {
    if (this.reportedErrors.has(utteranceId)) {
      return;
    }
    this.reportedErrors.add(utteranceId);
    await this.emit("ERROR", utteranceId, {
      error: error instanceof Error ? error.message : "Voice transcript submission failed",
      provider: this.provider,
    }, taskId, generation);
  }

  private monitorPlayout(utteranceId: string, pending: PendingSpeech<H>): void {
    if (pending.monitorStarted || pending.handle === undefined || this.session?.waitForPlayout === undefined) {
      return;
    }
    pending.monitorStarted = true;
    void this.session.waitForPlayout(pending.handle).then(
      () => this.clearSpeech(utteranceId, pending.generation),
      async (error: unknown) => {
        if (!this.playback.isCurrent(pending.generation)) {
          return;
        }
        await this.emitPlaybackFallback(utteranceId, pending, error);
      },
    ).catch((error: unknown) => {
      console.error("Voice playback monitoring failed", error);
    });
  }

  private async suppress(utteranceId: string, text: string, generation: number, taskId?: string): Promise<void> {
    const pending = this.pendingSpeech.get(utteranceId);
    if (pending?.status !== "SUPPRESSED") {
      this.playback.submit(generation, text, () => {
        throw new Error("An obsolete response must not reach speech");
      });
    }
    await this.playback.discard(generation);
    await this.emitStale(utteranceId, taskId, generation);
    this.clearSpeech(utteranceId, generation);
  }

  private async emitStale(utteranceId: string, taskId: string | undefined, generation: number): Promise<void> {
    await this.emit("STALE_RESPONSE_SUPPRESSED", utteranceId, {
      staleResponseSuppressions: this.playback.staleResponseSuppressions,
      provider: this.provider,
    }, taskId, generation);
  }

  private async emitPlaybackFallback(
    utteranceId: string,
    pending: PendingSpeech<H>,
    error?: unknown,
  ): Promise<void> {
    await this.emit("FALLBACK_ACTIVATED", utteranceId, {
      text: pending.text,
      visualOnly: true,
      fallback: "VOICE_IN_VISUAL_OUT",
      speech: "FAILED",
      ttsStartedAt: pending.ttsStartedAt,
      error: error instanceof Error ? error.name : undefined,
      provider: this.provider,
    }, pending.taskId, pending.generation);
  }

  private clearSpeech(utteranceId: string, generation: number): void {
    if (this.responseGenerations.get(utteranceId) === generation) {
      this.responseGenerations.delete(utteranceId);
    }
    if (this.pendingSpeech.get(utteranceId)?.generation === generation) {
      this.pendingSpeech.delete(utteranceId);
    }
  }

  private async emit(
    type: VoiceRuntimeEventType,
    utteranceId: string,
    data: Record<string, unknown>,
    taskId?: string,
    generation?: number,
  ): Promise<void> {
    const event: VoiceRuntimeEvent = {
      schemaVersion: 1,
      id: this.createId(),
      utteranceId,
      type,
      actor: this.actor,
      at: this.timestamp(),
      data,
      ...(taskId === undefined ? {} : { taskId }),
      ...(generation === undefined ? {} : { generation }),
    };
    this.observe?.(event);
    await this.publishEvent(event);
  }

  private timestamp(): string {
    return new Date(this.now()).toISOString();
  }
}

export function observeVoiceRuntimeEvent(store: VoiceRuntimeStore, event: VoiceRuntimeEvent): void {
  const trace = store.getTrace(event.utteranceId);
  if (trace === undefined) {
    return;
  }
  const data = event.data ?? {};
  if (event.type === "STALE_RESPONSE_SUPPRESSED") {
    const staleResponseSuppressions = typeof data.staleResponseSuppressions === "number"
      ? data.staleResponseSuppressions
      : trace.staleResponseSuppressions + 1;
    store.updateTrace({ ...trace, staleResponseSuppressions, updatedAt: event.at });
  } else if (event.type === "FALLBACK_ACTIVATED") {
    store.updateTrace({ ...trace, fallback: "VOICE_IN_VISUAL_OUT", updatedAt: event.at });
  }

  if (event.type === "INTERRUPTION_DETECTED") {
    store.recordStageTimestamps(event.utteranceId, {
      interruptedAt: stringValue(data.interruptedAt) ?? event.at,
    }, {}, event.at);
  } else if (event.type === "PLAYBACK_STARTED") {
    store.recordStageTimestamps(event.utteranceId, {
      playbackStartedAt: stringValue(data.playbackStartedAt) ?? event.at,
    }, latencyStages(data.stages), event.at);
  } else if (event.type === "PLAYBACK_STOPPED") {
    store.recordStageTimestamps(event.utteranceId, {
      playbackStoppedAt: stringValue(data.playbackStoppedAt) ?? event.at,
    }, latencyStages(data.stages), event.at);
  }

  if (!isVoiceEventType(event.type)) {
    return;
  }
  store.appendEvent({
    schemaVersion: 1,
    id: event.id,
    utteranceId: event.utteranceId,
    type: event.type,
    actor: event.actor,
    at: event.at,
    ...(event.taskId === undefined ? {} : { taskId: event.taskId }),
    ...(event.generation === undefined ? {} : { generation: event.generation }),
    ...(event.data === undefined ? {} : { data: event.data }),
  });
}

function elapsedMs(startedAt: string, finishedAt: string): number {
  return Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
}

function parseManualTurnPayload(payload: string): { utteranceId?: string; taskId?: string } {
  if (!payload.trim()) {
    return {};
  }
  const value: unknown = JSON.parse(payload);
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Manual turn payload must be a JSON object");
  }
  const record = value as Record<string, unknown>;
  const utteranceId = optionalNonEmptyString(record.utteranceId, "utteranceId");
  const taskId = optionalNonEmptyString(record.taskId, "taskId");
  return {
    ...(utteranceId === undefined ? {} : { utteranceId }),
    ...(taskId === undefined ? {} : { taskId }),
  };
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${field} must be a non-empty string`);
  }
  return value.trim();
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function latencyStages(value: unknown): Partial<VoiceLatencyStages> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  const stages = value as Record<string, unknown>;
  return Object.fromEntries(Object.entries(stages).filter((entry): entry is [string, number] =>
    typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] >= 0));
}

function isVoiceEventType(type: VoiceRuntimeEventType): type is VoiceEventType {
  return type !== "PROVIDER_CONFIGURED" && type !== "MANUAL_TURN_STARTED" && type !== "MANUAL_TURN_CANCELLED";
}
