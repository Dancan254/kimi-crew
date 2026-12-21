import { randomUUID } from "node:crypto";
import { answerConversationQuery, classifyConversationQuery } from "./conversation.js";
import type { RepositoryScope, SteeringEvent } from "./contracts.js";
import type { CrewControl } from "./control-api.js";
import { ConflictError, ValidationError } from "./errors.js";
import { canonicalJson } from "./ids.js";
import {
  MAX_VOICE_TRANSCRIPT_LENGTH,
  classifyVoiceTranscript,
  normalizeVoiceTranscript,
  requiresTypedApproval,
} from "./voice-policy.js";
import type {
  SubmitVoiceTranscriptInput,
  VoiceAcknowledgment,
  VoiceClassification,
  VoiceEvent,
  VoiceProviderConfiguration,
  VoiceTrace,
} from "./voice-contracts.js";
import { VoiceStore } from "./voice-store.js";

export interface VoiceTtsContext {
  utteranceId: string;
  taskId: string;
  actor: string;
}

export interface VoiceTtsProvider {
  available?: boolean;
  isAvailable?(): boolean | Promise<boolean>;
  speak?(text: string, context: VoiceTtsContext): void | Promise<void>;
  synthesize?(text: string, context: VoiceTtsContext): void | Promise<void>;
}

export type VoiceTtsSpeak = (text: string, context: VoiceTtsContext) => void | Promise<void>;

export interface VoiceCoordinatorOptions {
  control: CrewControl;
  store: VoiceStore;
  defaultRepository?: RepositoryScope;
  repository?: RepositoryScope;
  tts?: VoiceTtsProvider | VoiceTtsSpeak;
  speak?: VoiceTtsSpeak;
  ttsEnabled?: boolean;
  ttsAvailable?: boolean | (() => boolean | Promise<boolean>);
  ttsTimeoutMs?: number;
  network?: string;
  maxTranscriptLength?: number;
  now?: () => string;
}

interface StoredAcknowledgment {
  taskId: string;
  intent: VoiceClassification["intent"];
  transcript: string;
  text: string;
  visualOnly: boolean;
  steering?: SteeringEvent;
}

interface PendingSubmission {
  fingerprint: string;
  promise: Promise<VoiceAcknowledgment>;
}

export class VoiceCoordinator {
  private readonly control: CrewControl;
  private readonly store: VoiceStore;
  private readonly defaultRepository: RepositoryScope;
  private readonly ttsTimeoutMs: number;
  private readonly maxTranscriptLength: number;
  private readonly clock: () => string;
  private readonly pending = new Map<string, PendingSubmission>();

  constructor(private readonly options: VoiceCoordinatorOptions) {
    this.control = options.control;
    this.store = options.store;
    const repository = options.defaultRepository ?? options.repository;
    if (!repository) {
      throw new ValidationError("A default RepositoryScope is required for voice task creation");
    }
    this.defaultRepository = clone(repository);
    this.ttsTimeoutMs = options.ttsTimeoutMs ?? 1_500;
    this.maxTranscriptLength = options.maxTranscriptLength ?? MAX_VOICE_TRANSCRIPT_LENGTH;
    this.clock = options.now ?? (() => new Date().toISOString());
    if (!Number.isFinite(this.ttsTimeoutMs) || this.ttsTimeoutMs <= 0) {
      throw new ValidationError("TTS timeout must be a positive finite number");
    }
  }

  async submitFinalTranscript(input: SubmitVoiceTranscriptInput): Promise<VoiceAcknowledgment> {
    const transcript = normalizeVoiceTranscript(input.transcript, this.maxTranscriptLength);
    validateInput(input);
    const normalized: SubmitVoiceTranscriptInput = {
      ...input,
      transcript,
      utteranceId: input.utteranceId.trim(),
      actor: input.actor.trim(),
      ...(input.taskId === undefined ? {} : { taskId: input.taskId.trim() }),
      provider: clone(input.provider),
    };
    const fingerprint = canonicalJson(normalized);
    const pending = this.pending.get(normalized.utteranceId);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        throw new ConflictError(`Voice utterance ${normalized.utteranceId} is already being processed with different input`);
      }
      return pending.promise;
    }
    const promise = this.process(normalized).finally(() => this.pending.delete(normalized.utteranceId));
    this.pending.set(normalized.utteranceId, { fingerprint, promise });
    return promise;
  }

  private async process(input: SubmitVoiceTranscriptInput): Promise<VoiceAcknowledgment> {
    const existing = this.store.getTrace(input.utteranceId);
    if (existing) {
      assertMatchingTrace(existing, input);
      const replay = this.storedAcknowledgment(existing);
      if (replay) return replay;
    }

    const conversationQuery = classifyConversationQuery(input.transcript, input.taskId);
    const directQuery = conversationQuery === "task_status" ? undefined : conversationQuery;
    const classification = directQuery
      ? { intent: "status" as const, instruction: input.transcript, reason: "Read-only workspace question." }
      : classifyVoiceTranscript(input.transcript, input.taskId, this.maxTranscriptLength);
    const finalTranscriptAt = existing?.finalTranscriptAt ?? this.clock();
    let trace: VoiceTrace = existing ?? {
      schemaVersion: 1,
      utteranceId: input.utteranceId,
      correlationId: `voice:${input.utteranceId}`,
      ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
      actor: input.actor,
      transcript: input.transcript,
      intent: classification.intent,
      ...(input.speechStartedAt === undefined ? {} : { speechStartedAt: input.speechStartedAt }),
      endpointAt: input.endpointAt,
      ...(input.transcriptionStartedAt === undefined ? {} : { transcriptionStartedAt: input.transcriptionStartedAt }),
      finalTranscriptAt,
      staleResponseSuppressions: 0,
      fallback: "NONE",
      provider: clone(input.provider),
      stages: {},
      createdAt: finalTranscriptAt,
      updatedAt: finalTranscriptAt,
    };
    if (!existing) {
      trace = this.store.createTrace(trace, this.options.network);
    }
    trace = this.store.recordStageTimestamps(input.utteranceId, {
      ...(input.speechStartedAt === undefined ? {} : { speechStartedAt: input.speechStartedAt }),
      ...(input.transcriptionStartedAt === undefined ? {} : { transcriptionStartedAt: input.transcriptionStartedAt }),
      finalTranscriptAt,
    }, {
      ...durationStage("endpointingMs", input.speechStartedAt, input.endpointAt),
      ...durationStage("transcriptionMs", input.transcriptionStartedAt ?? input.endpointAt, finalTranscriptAt),
    }, finalTranscriptAt);

    this.appendInitialEvents(trace, input);
    this.appendEvent(trace, "TRANSCRIPT_FINAL", finalTranscriptAt, "transcript-final", {
      transcript: input.transcript,
      reason: classification.reason,
    });

    if (requiresTypedApproval(input.transcript)) {
      return this.respondWithoutTtsLoss(trace, {
        taskId: trace.taskId ?? "",
        intent: classification.intent,
        transcript: input.transcript,
        text: "Typed approval required for this action. No action was taken.",
        visualOnly: false,
      });
    }

    if (directQuery) {
      return this.respondWithoutTtsLoss(trace, {
        taskId: trace.taskId ?? "",
        intent: classification.intent,
        transcript: input.transcript,
        text: await answerConversationQuery(this.control, directQuery, input.taskId),
        visualOnly: false,
      });
    }

    let steering: SteeringEvent | undefined;
    try {
      const steeringSubmittedAt = trace.steeringSubmittedAt ?? this.clock();
      trace = this.store.recordStageTimestamps(trace.utteranceId, { steeringSubmittedAt }, {}, steeringSubmittedAt);
      this.appendEvent(trace, "STEERING_SUBMITTED", steeringSubmittedAt, "steering-submitted", {
        intent: classification.intent,
        instruction: classification.instruction,
      });
      if (classification.intent === "task") {
        const task = await this.control.createTask({
          objective: input.transcript,
          repository: clone(this.defaultRepository),
          idempotencyKey: `voice:${input.utteranceId}`,
          origin: { interface: "voice", actor: input.actor, externalId: input.utteranceId },
          correlationId: trace.correlationId,
        });
        trace = this.store.updateTrace({ ...trace, taskId: task.id, updatedAt: this.clock() });
      } else {
        const taskId = input.taskId;
        if (!taskId) throw new ValidationError(`${classification.intent} requires an active task ID`);
        steering = await this.control.steerTask({
          taskId,
          intent: classification.intent,
          instruction: classification.instruction,
          clientKey: `voice:${input.utteranceId}`,
          actor: input.actor,
          origin: "voice",
        });
      }
      const steeringAcceptedAt = this.clock();
      trace = this.store.recordStageTimestamps(trace.utteranceId, { steeringAcceptedAt }, {
        ...durationStage("steeringMs", trace.steeringSubmittedAt, steeringAcceptedAt),
      }, steeringAcceptedAt);
      this.appendEvent(trace, "STEERING_ACCEPTED", steeringAcceptedAt, "steering-accepted", {
        ...(steering ? { steeringId: steering.id, status: steering.status } : {}),
      });
    } catch (error) {
      this.recordError(trace, error);
      throw error;
    }

    let text: string;
    if (classification.intent === "task") {
      text = "Task created. Kimi is preparing the specification for your approval.";
    } else if (classification.intent === "status") {
      const currentTask = await this.control.getTask(trace.taskId ?? input.taskId ?? "");
      text = currentTask
        ? `Your task is ${humanState(currentTask.state)}.`
        : "I couldn’t find the active task. Select a task and try again.";
    } else if (classification.intent === "cancel") {
      text = "Done. Cancellation submitted.";
    } else if (classification.intent === "queue") {
      text = "Got it. Your instruction is queued.";
    } else {
      text = "Got it. Steering submitted.";
    }
    return this.respondWithoutTtsLoss(trace, {
      taskId: trace.taskId ?? input.taskId ?? "",
      intent: classification.intent,
      transcript: input.transcript,
      text,
      visualOnly: false,
      ...(steering ? { steering } : {}),
    });
  }

  private async respondWithoutTtsLoss(trace: VoiceTrace, stored: StoredAcknowledgment): Promise<VoiceAcknowledgment> {
    const available = await this.ttsIsAvailable(trace);
    if (!available) {
      trace = this.activateFallback(trace, "TTS is disabled or unavailable");
    }
    const responseAt = trace.responseAt ?? this.clock();
    trace = this.store.recordStageTimestamps(trace.utteranceId, { responseAt }, {
      ...durationStage("responseMs", trace.steeringAcceptedAt ?? trace.finalTranscriptAt, responseAt),
      ...durationStage("endToEndAcknowledgmentMs", trace.endpointAt, responseAt),
    }, responseAt);
    const acknowledgment = this.acknowledgment(trace, { ...stored, visualOnly: !available });
    this.appendEvent(trace, "RESPONSE_READY", responseAt, "response-ready", {
      acknowledgment: storedAcknowledgmentData({ ...stored, visualOnly: !available }),
    });
    if (!available) return { ...acknowledgment, trace };

    const ttsStartedAt = trace.ttsStartedAt ?? this.clock();
    trace = this.store.recordStageTimestamps(trace.utteranceId, { ttsStartedAt }, {}, ttsStartedAt);
    this.appendEvent(trace, "TTS_STARTED", ttsStartedAt, "tts-started", {});
    try {
      await this.speak(stored.text, {
        utteranceId: trace.utteranceId,
        taskId: stored.taskId,
        actor: trace.actor,
      });
      const completedAt = this.clock();
      trace = this.store.recordStageTimestamps(trace.utteranceId, {}, {
        ...durationStage("ttsMs", ttsStartedAt, completedAt),
      }, completedAt);
      return { ...acknowledgment, trace, visualOnly: false };
    } catch (error) {
      this.recordError(trace, error);
      trace = this.activateFallback(trace, `TTS failed: ${errorMessage(error)}`);
      return { ...acknowledgment, trace, visualOnly: true };
    }
  }

  private appendInitialEvents(trace: VoiceTrace, input: SubmitVoiceTranscriptInput): void {
    if (input.speechStartedAt) {
      this.appendEvent(trace, "SPEECH_STARTED", input.speechStartedAt, "speech-started", {});
    }
    this.appendEvent(trace, "ENDPOINT_DETECTED", input.endpointAt, "endpoint-detected", {
      ...(this.options.network === undefined ? {} : { network: this.options.network }),
    });
    if (input.transcriptionStartedAt) {
      this.appendEvent(trace, "TRANSCRIPTION_STARTED", input.transcriptionStartedAt, "transcription-started", {});
    }
  }

  private appendEvent(
    trace: VoiceTrace,
    type: VoiceEvent["type"],
    at: string,
    suffix: string,
    data: Record<string, unknown>,
  ): VoiceEvent {
    return this.store.appendEvent({
      schemaVersion: 1,
      id: `voice:${trace.utteranceId}:${suffix}`,
      utteranceId: trace.utteranceId,
      ...(trace.taskId === undefined ? {} : { taskId: trace.taskId }),
      type,
      actor: trace.actor,
      at,
      data,
    });
  }

  private storedAcknowledgment(trace: VoiceTrace): VoiceAcknowledgment | undefined {
    const event = this.store.listEvents(trace.utteranceId).find((candidate) => candidate.type === "RESPONSE_READY");
    const value = event?.data?.acknowledgment;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    return this.acknowledgment(trace, value as unknown as StoredAcknowledgment);
  }

  private acknowledgment(trace: VoiceTrace, stored: StoredAcknowledgment): VoiceAcknowledgment {
    return {
      utteranceId: trace.utteranceId,
      taskId: stored.taskId,
      intent: stored.intent,
      transcript: stored.transcript,
      text: stored.text,
      visualOnly: stored.visualOnly || trace.fallback !== "NONE",
      ...(stored.steering ? { steering: clone(stored.steering) } : {}),
      trace: clone(trace),
    };
  }

  private async ttsIsAvailable(trace: VoiceTrace): Promise<boolean> {
    if (this.options.ttsEnabled === false || this.options.ttsAvailable === false) return false;
    if (!this.ttsSpeak()) return false;
    try {
      if (typeof this.options.ttsAvailable === "function" && !await this.options.ttsAvailable()) return false;
      if (typeof this.options.tts === "object") {
        if (this.options.tts.available === false) return false;
        if (this.options.tts.isAvailable && !await this.options.tts.isAvailable()) return false;
      }
      return true;
    } catch (error) {
      this.recordError(trace, error);
      return false;
    }
  }

  private ttsSpeak(): VoiceTtsSpeak | undefined {
    if (this.options.speak) return this.options.speak;
    if (typeof this.options.tts === "function") return this.options.tts;
    return this.options.tts?.speak ?? this.options.tts?.synthesize;
  }

  private async speak(text: string, context: VoiceTtsContext): Promise<void> {
    const speak = this.ttsSpeak();
    if (!speak) throw new Error("TTS provider is unavailable");
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`TTS timed out after ${this.ttsTimeoutMs}ms`)), this.ttsTimeoutMs);
    });
    try {
      await Promise.race([Promise.resolve().then(() => speak(text, context)), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private activateFallback(trace: VoiceTrace, reason: string): VoiceTrace {
    const at = this.clock();
    const next = this.store.updateTrace({
      ...trace,
      fallback: trace.fallback === "TEXT_ONLY" ? "TEXT_ONLY" : "VOICE_IN_VISUAL_OUT",
      updatedAt: at,
    });
    const existing = this.store.listEvents(trace.utteranceId).find((event) => event.type === "FALLBACK_ACTIVATED");
    if (!existing) {
      this.appendEvent(next, "FALLBACK_ACTIVATED", at, "fallback-activated", {
        fallback: next.fallback,
        reason,
      });
    }
    return next;
  }

  private recordError(trace: VoiceTrace, error: unknown): void {
    this.store.appendEvent({
      schemaVersion: 1,
      id: `voice:${trace.utteranceId}:error:${randomUUID()}`,
      utteranceId: trace.utteranceId,
      ...(trace.taskId === undefined ? {} : { taskId: trace.taskId }),
      type: "ERROR",
      actor: trace.actor,
      at: this.clock(),
      data: { message: errorMessage(error) },
    });
  }
}

function humanState(state: string): string {
  return state.toLowerCase().replaceAll("_", " ");
}

function validateInput(input: SubmitVoiceTranscriptInput): void {
  if (!input.utteranceId?.trim() || !input.actor?.trim()) {
    throw new ValidationError("Voice utteranceId and actor must be non-empty strings");
  }
  if (input.taskId !== undefined && !input.taskId.trim()) {
    throw new ValidationError("Voice taskId must be non-empty when supplied");
  }
  validateTimestamp(input.endpointAt, "endpointAt");
  if (input.speechStartedAt !== undefined) validateTimestamp(input.speechStartedAt, "speechStartedAt");
  if (input.transcriptionStartedAt !== undefined) validateTimestamp(input.transcriptionStartedAt, "transcriptionStartedAt");
  validateProvider(input.provider);
}

function validateProvider(provider: VoiceProviderConfiguration): void {
  if (!provider || !provider.sttProvider?.trim() || !provider.sttModel?.trim()) {
    throw new ValidationError("Voice provider requires sttProvider and sttModel");
  }
  const transport = provider.transport ?? "livekit";
  if (transport === "livekit" && !provider.livekitUrl?.trim()) {
    throw new ValidationError("LiveKit voice provider requires livekitUrl");
  }
  if (transport === "websocket" && !provider.websocketUrl?.trim()) {
    throw new ValidationError("WebSocket voice provider requires websocketUrl");
  }
  if (!["livekit", "websocket"].includes(transport)) {
    throw new ValidationError("Voice provider transport must be livekit or websocket");
  }
  if (!["vad", "manual", "stt"].includes(provider.turnDetection)) {
    throw new ValidationError("Voice provider turnDetection must be vad, manual, or stt");
  }
  if (transport === "websocket" && provider.turnDetection === "stt") {
    throw new ValidationError("WebSocket voice turnDetection must be vad or manual");
  }
}

function validateTimestamp(value: string, field: string): void {
  if (!value || !Number.isFinite(Date.parse(value))) {
    throw new ValidationError(`${field} must be a valid timestamp`);
  }
}

function assertMatchingTrace(trace: VoiceTrace, input: SubmitVoiceTranscriptInput): void {
  if (
    trace.transcript !== input.transcript
    || trace.actor !== input.actor
    || (input.taskId !== undefined && trace.taskId !== input.taskId)
    || canonicalJson(trace.provider) !== canonicalJson(input.provider)
  ) {
    throw new ConflictError(`Voice utterance ${input.utteranceId} was reused with different input`);
  }
}

function durationStage<Key extends "endpointingMs" | "transcriptionMs" | "steeringMs" | "responseMs" | "endToEndAcknowledgmentMs" | "ttsMs">(
  key: Key,
  startedAt: string | undefined,
  completedAt: string,
): { [K in Key]?: number } {
  if (!startedAt) return {};
  const duration = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(duration) && duration >= 0 ? { [key]: duration } as { [K in Key]?: number } : {};
}

function storedAcknowledgmentData(acknowledgment: StoredAcknowledgment): Record<string, unknown> {
  return {
    taskId: acknowledgment.taskId,
    intent: acknowledgment.intent,
    transcript: acknowledgment.transcript,
    text: acknowledgment.text,
    visualOnly: acknowledgment.visualOnly,
    ...(acknowledgment.steering ? { steering: acknowledgment.steering } : {}),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
