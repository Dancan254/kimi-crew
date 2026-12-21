import { DatabaseSync } from "node:sqlite";
import { ConflictError, ValidationError } from "./errors.js";
import { canonicalJson } from "./ids.js";
import type {
  VoiceEvent,
  VoiceLatencyReport,
  VoiceLatencyStages,
  VoiceProviderConfiguration,
  VoiceTrace,
} from "./voice-contracts.js";

export type VoiceTraceTimestampField =
  | "speechStartedAt"
  | "endpointAt"
  | "transcriptionStartedAt"
  | "finalTranscriptAt"
  | "steeringSubmittedAt"
  | "steeringAcceptedAt"
  | "responseAt"
  | "ttsStartedAt"
  | "playbackStartedAt"
  | "playbackStoppedAt"
  | "interruptedAt";

export type VoiceTraceTimestamps = Partial<Pick<VoiceTrace, VoiceTraceTimestampField>>;

export interface VoiceLatencyQuery {
  provider: VoiceProviderConfiguration;
  network?: string;
}

interface TraceRow {
  data: string;
  network: string | null;
}

interface EventRow {
  data: string;
}

const LATENCY_STAGES = [
  "endpointingMs",
  "transcriptionMs",
  "steeringMs",
  "responseMs",
  "endToEndAcknowledgmentMs",
  "ttsMs",
  "playbackStopMs",
] as const;

const TIMESTAMP_FIELDS = [
  "speechStartedAt",
  "endpointAt",
  "transcriptionStartedAt",
  "finalTranscriptAt",
  "steeringSubmittedAt",
  "steeringAcceptedAt",
  "responseAt",
  "ttsStartedAt",
  "playbackStartedAt",
  "playbackStoppedAt",
  "interruptedAt",
] as const;

export class VoiceStore {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(filename: string) {
    this.database = new DatabaseSync(filename);
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA foreign_keys = ON");
    this.database.exec("PRAGMA synchronous = FULL");
    this.database.exec("PRAGMA busy_timeout = 5000");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS voice_traces (
        utterance_id TEXT PRIMARY KEY,
        correlation_id TEXT NOT NULL,
        task_id TEXT,
        actor TEXT NOT NULL,
        provider TEXT NOT NULL,
        network TEXT,
        data TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS voice_traces_provider_idx ON voice_traces(provider, network);
      CREATE TABLE IF NOT EXISTS voice_events (
        id TEXT PRIMARY KEY,
        utterance_id TEXT NOT NULL REFERENCES voice_traces(utterance_id) ON DELETE CASCADE,
        sequence INTEGER NOT NULL,
        event_order INTEGER NOT NULL,
        type TEXT NOT NULL,
        task_id TEXT,
        at TEXT NOT NULL,
        data TEXT NOT NULL,
        UNIQUE(utterance_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS voice_events_utterance_idx ON voice_events(utterance_id, sequence);
    `);
  }

  close(): void {
    if (!this.closed) {
      this.database.close();
      this.closed = true;
    }
  }

  createTrace(trace: VoiceTrace, network?: string): VoiceTrace {
    const stored = clone(trace);
    validateTrace(stored);
    const existing = this.getTrace(stored.utteranceId);
    if (existing) {
      if (!equalJson(existing, stored)) {
        throw new ConflictError(`Voice utterance ${stored.utteranceId} was reused with different trace input`);
      }
      return existing;
    }
    this.database.prepare(`
      INSERT INTO voice_traces(
        utterance_id, correlation_id, task_id, actor, provider, network, data, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      stored.utteranceId,
      stored.correlationId,
      stored.taskId ?? null,
      stored.actor,
      canonicalJson(stored.provider),
      network ?? null,
      JSON.stringify(stored),
      stored.createdAt,
      stored.updatedAt,
    );
    return stored;
  }

  getTrace(utteranceId: string): VoiceTrace | undefined {
    const row = this.database.prepare("SELECT data, network FROM voice_traces WHERE utterance_id = ?")
      .get(utteranceId) as TraceRow | undefined;
    return row ? JSON.parse(row.data) as VoiceTrace : undefined;
  }

  updateTrace(trace: VoiceTrace): VoiceTrace {
    validateTrace(trace);
    const current = this.getTrace(trace.utteranceId);
    if (!current) {
      throw new ValidationError(`Unknown voice utterance ${trace.utteranceId}`);
    }
    if (current.correlationId !== trace.correlationId || current.actor !== trace.actor || current.createdAt !== trace.createdAt) {
      throw new ConflictError("Voice trace utterance identity, actor, and creation timestamp are immutable");
    }
    const stored = clone(trace);
    this.database.prepare(`
      UPDATE voice_traces
      SET task_id = ?, provider = ?, data = ?, updated_at = ?
      WHERE utterance_id = ?
    `).run(
      stored.taskId ?? null,
      canonicalJson(stored.provider),
      JSON.stringify(stored),
      stored.updatedAt,
      stored.utteranceId,
    );
    return stored;
  }

  appendEvent(event: VoiceEvent): VoiceEvent {
    const stored = clone(event);
    if (!stored.id || !stored.utteranceId || !stored.actor || !stored.at) {
      throw new ValidationError("Voice events require id, utteranceId, actor, and at");
    }
    return this.transaction(() => {
      const byId = this.database.prepare("SELECT data FROM voice_events WHERE id = ?").get(stored.id) as EventRow | undefined;
      if (byId) {
        const existing = JSON.parse(byId.data) as VoiceEvent;
        if (!equalJson(existing, stored)) {
          throw new ConflictError(`Voice event ${stored.id} was reused with different input`);
        }
        return existing;
      }
      if (!this.getTrace(stored.utteranceId)) {
        throw new ValidationError(`Unknown voice utterance ${stored.utteranceId}`);
      }
      const sequence = this.nextEventSequence(stored.utteranceId);
      const eventOrder = this.nextEventOrder();
      this.database.prepare(`
        INSERT INTO voice_events(id, utterance_id, sequence, event_order, type, task_id, at, data)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        stored.id,
        stored.utteranceId,
        sequence,
        eventOrder,
        stored.type,
        stored.taskId ?? null,
        stored.at,
        JSON.stringify(stored),
      );
      return stored;
    });
  }

  listEvents(utteranceId?: string): VoiceEvent[] {
    const rows = utteranceId === undefined
      ? this.database.prepare("SELECT data FROM voice_events ORDER BY event_order").all() as unknown as EventRow[]
      : this.database.prepare("SELECT data FROM voice_events WHERE utterance_id = ? ORDER BY sequence")
        .all(utteranceId) as unknown as EventRow[];
    return rows.map((row) => JSON.parse(row.data) as VoiceEvent);
  }

  recordStageTimestamps(
    utteranceId: string,
    timestamps: VoiceTraceTimestamps,
    stages: Partial<VoiceLatencyStages> = {},
    at = new Date().toISOString(),
  ): VoiceTrace {
    const current = this.getTrace(utteranceId);
    if (!current) {
      throw new ValidationError(`Unknown voice utterance ${utteranceId}`);
    }
    const next: VoiceTrace = { ...current, updatedAt: at, stages: { ...current.stages } };
    for (const field of TIMESTAMP_FIELDS) {
      const value = timestamps[field];
      if (value !== undefined) next[field] = value;
    }
    for (const stage of LATENCY_STAGES) {
      const value = stages[stage];
      if (value !== undefined) {
        if (!Number.isFinite(value) || value < 0) {
          throw new ValidationError(`Voice latency ${stage} must be a non-negative finite number`);
        }
        next.stages[stage] = value;
      }
    }
    return this.updateTrace(next);
  }

  recordStage(utteranceId: string, stage: keyof VoiceLatencyStages, durationMs: number): VoiceTrace;
  recordStage(utteranceId: string, timestamp: VoiceTraceTimestampField, at: string): VoiceTrace;
  recordStage(
    utteranceId: string,
    field: keyof VoiceLatencyStages | VoiceTraceTimestampField,
    value: number | string,
  ): VoiceTrace {
    if (typeof value === "number") {
      if (!LATENCY_STAGES.includes(field as keyof VoiceLatencyStages)) {
        throw new ValidationError(`Unknown voice latency stage ${field}`);
      }
      return this.recordStageTimestamps(utteranceId, {}, { [field]: value });
    }
    if (!TIMESTAMP_FIELDS.includes(field as VoiceTraceTimestampField)) {
      throw new ValidationError(`Unknown voice timestamp field ${field}`);
    }
    return this.recordStageTimestamps(utteranceId, { [field]: value });
  }

  latencyReport(provider: VoiceProviderConfiguration, network?: string): VoiceLatencyReport;
  latencyReport(query: VoiceLatencyQuery): VoiceLatencyReport;
  latencyReport(queryOrProvider: VoiceLatencyQuery | VoiceProviderConfiguration, network?: string): VoiceLatencyReport {
    const query = "provider" in queryOrProvider
      ? queryOrProvider
      : { provider: queryOrProvider, ...(network === undefined ? {} : { network }) };
    const providerJson = canonicalJson(query.provider);
    const rows = this.database.prepare("SELECT data, network FROM voice_traces WHERE provider = ?")
      .all(providerJson) as unknown as TraceRow[];
    const traces = rows
      .filter((row) => query.network === undefined || row.network === query.network)
      .map((row) => JSON.parse(row.data) as VoiceTrace);
    const percentiles = {} as VoiceLatencyReport["percentiles"];
    for (const stage of LATENCY_STAGES) {
      const samples = traces
        .map((trace) => trace.stages[stage])
        .filter((value): value is number => value !== undefined && Number.isFinite(value) && value >= 0)
        .sort((left, right) => left - right);
      percentiles[stage] = {
        sampleSize: samples.length,
        ...(samples.length ? { p50: percentile(samples, 0.5), p95: percentile(samples, 0.95) } : {}),
      };
    }
    return {
      sampleSize: traces.length,
      provider: clone(query.provider),
      ...(query.network === undefined ? {} : { network: query.network }),
      percentiles,
    };
  }

  getLatencyReport(provider: VoiceProviderConfiguration, network?: string): VoiceLatencyReport;
  getLatencyReport(query: VoiceLatencyQuery): VoiceLatencyReport;
  getLatencyReport(queryOrProvider: VoiceLatencyQuery | VoiceProviderConfiguration, network?: string): VoiceLatencyReport {
    return "provider" in queryOrProvider
      ? this.latencyReport(queryOrProvider)
      : this.latencyReport(queryOrProvider, network);
  }

  private nextEventSequence(utteranceId: string): number {
    const row = this.database.prepare(
      "SELECT COALESCE(MAX(sequence), 0) + 1 AS sequence FROM voice_events WHERE utterance_id = ?",
    ).get(utteranceId) as { sequence: number };
    return row.sequence;
  }

  private nextEventOrder(): number {
    const row = this.database.prepare("SELECT COALESCE(MAX(event_order), 0) + 1 AS value FROM voice_events")
      .get() as { value: number };
    return row.value;
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

function percentile(sortedSamples: readonly number[], quantile: number): number {
  const index = Math.max(0, Math.ceil(sortedSamples.length * quantile) - 1);
  return sortedSamples[index]!;
}

function validateTrace(trace: VoiceTrace): void {
  if (trace.schemaVersion !== 1 || !trace.utteranceId || !trace.correlationId || !trace.actor) {
    throw new ValidationError("Voice traces require schemaVersion 1, utteranceId, correlationId, and actor");
  }
  if (!trace.endpointAt || !trace.createdAt || !trace.updatedAt) {
    throw new ValidationError("Voice traces require endpointAt, createdAt, and updatedAt timestamps");
  }
}

function equalJson(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}
