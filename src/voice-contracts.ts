import type { SteeringEvent, SteeringIntent } from "./contracts.js";

export type VoiceIntent = SteeringIntent | "task";

export interface VoiceClassification {
  intent: VoiceIntent;
  instruction: string;
  reason: string;
}

export interface VoiceLatencyStages {
  endpointingMs?: number;
  transcriptionMs?: number;
  steeringMs?: number;
  responseMs?: number;
  endToEndAcknowledgmentMs?: number;
  ttsMs?: number;
  playbackStopMs?: number;
}

export interface VoiceProviderConfiguration {
  transport?: "livekit" | "websocket";
  livekitUrl?: string;
  websocketUrl?: string;
  sttProvider: string;
  sttModel: string;
  ttsProvider?: string;
  ttsModel?: string;
  turnDetection: "vad" | "manual" | "stt";
}

export interface VoiceTrace {
  schemaVersion: 1;
  utteranceId: string;
  correlationId: string;
  taskId?: string;
  actor: string;
  transcript?: string;
  intent?: VoiceIntent;
  speechStartedAt?: string;
  endpointAt: string;
  transcriptionStartedAt?: string;
  finalTranscriptAt?: string;
  steeringSubmittedAt?: string;
  steeringAcceptedAt?: string;
  responseAt?: string;
  ttsStartedAt?: string;
  playbackStartedAt?: string;
  playbackStoppedAt?: string;
  interruptedAt?: string;
  staleResponseSuppressions: number;
  fallback: "NONE" | "VOICE_IN_VISUAL_OUT" | "TEXT_ONLY";
  provider: VoiceProviderConfiguration;
  stages: VoiceLatencyStages;
  createdAt: string;
  updatedAt: string;
}

export type VoiceEventType =
  | "SPEECH_STARTED"
  | "ENDPOINT_DETECTED"
  | "TRANSCRIPTION_STARTED"
  | "TRANSCRIPT_INTERIM"
  | "TRANSCRIPT_FINAL"
  | "STEERING_SUBMITTED"
  | "STEERING_ACCEPTED"
  | "RESPONSE_READY"
  | "TTS_STARTED"
  | "PLAYBACK_STARTED"
  | "INTERRUPTION_DETECTED"
  | "PLAYBACK_STOPPED"
  | "STALE_RESPONSE_SUPPRESSED"
  | "FALLBACK_ACTIVATED"
  | "ERROR";

export interface VoiceEvent {
  schemaVersion: 1;
  id: string;
  utteranceId: string;
  taskId?: string;
  type: VoiceEventType;
  actor: string;
  at: string;
  generation?: number;
  data?: Record<string, unknown>;
}

export interface SubmitVoiceTranscriptInput {
  utteranceId: string;
  transcript: string;
  actor: string;
  endpointAt: string;
  taskId?: string;
  speechStartedAt?: string;
  transcriptionStartedAt?: string;
  provider: VoiceProviderConfiguration;
}

export interface VoiceAcknowledgment {
  utteranceId: string;
  taskId: string;
  intent: VoiceIntent;
  transcript: string;
  text: string;
  visualOnly: boolean;
  steering?: SteeringEvent;
  trace: VoiceTrace;
}

export interface VoiceLatencyReport {
  sampleSize: number;
  provider: VoiceProviderConfiguration;
  network?: string;
  percentiles: Record<keyof VoiceLatencyStages, { sampleSize: number; p50?: number; p95?: number }>;
}
