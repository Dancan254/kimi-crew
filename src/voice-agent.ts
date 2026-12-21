import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  AgentSession,
  AgentSessionEventTypes,
  ServerOptions,
  StopResponse,
  cli,
  defineAgent,
  voice,
  type SpeechHandle,
} from "@livekit/agents";
import * as openai from "@livekit/agents-plugin-openai";
import * as silero from "@livekit/agents-plugin-silero";
import { RoomEvent, type Participant, type RemoteParticipant, type Room } from "@livekit/rtc-node";

import type { RepositoryScope } from "./contracts.js";
import { CoordinatorControl } from "./coordinator-control.js";
import { Coordinator } from "./coordinator.js";
import { VoiceCoordinator } from "./voice-coordinator.js";
import type { VoiceProviderConfiguration } from "./voice-contracts.js";
import {
  LiveKitVoiceRuntime,
  VOICE_RPC_METHODS,
  VOICE_TEXT_TOPIC,
  observeVoiceRuntimeEvent,
} from "./voice-livekit.js";
import { VoiceStore } from "./voice-store.js";

const DEFAULT_AGENT_NAME = "kimi-crew-voice";
const DEFAULT_STT_MODEL = "gpt-4o-mini-transcribe";
const DEFAULT_TTS_MODEL = "gpt-4o-mini-tts";

export interface VoiceAgentEnvironment {
  livekitUrl: string;
  openAIApiKey: string;
  openAIBaseURL?: string;
  sttModel: string;
  ttsModel: string;
  ttsVoice: openai.TTSOptions["voice"];
  ttsEnabled: boolean;
  turnDetection: VoiceProviderConfiguration["turnDetection"];
  ttsTimeoutMs: number;
  database: string;
  repositoriesFile: string;
  repositoryId?: string;
}

interface VoiceParticipantContext {
  actor: string;
  taskId?: string;
}

export function resolveVoiceAgentEnvironment(env: NodeJS.ProcessEnv = process.env): VoiceAgentEnvironment {
  const turnDetection = env.KIMI_CREW_TURN_DETECTION?.trim() || "vad";
  if (turnDetection !== "vad" && turnDetection !== "manual" && turnDetection !== "stt") {
    throw new Error("KIMI_CREW_TURN_DETECTION must be vad, manual, or stt");
  }
  return {
    livekitUrl: requiredEnvironment(env, "LIVEKIT_URL"),
    openAIApiKey: requiredEnvironment(env, "OPENAI_API_KEY"),
    ...(optionalEnvironment(env, "OPENAI_BASE_URL") === undefined
      ? {}
      : { openAIBaseURL: optionalEnvironment(env, "OPENAI_BASE_URL")! }),
    sttModel: optionalEnvironment(env, "OPENAI_STT_MODEL") ?? DEFAULT_STT_MODEL,
    ttsModel: optionalEnvironment(env, "OPENAI_TTS_MODEL") ?? DEFAULT_TTS_MODEL,
    ttsVoice: (optionalEnvironment(env, "OPENAI_TTS_VOICE") ?? "alloy") as openai.TTSOptions["voice"],
    ttsEnabled: optionalEnvironment(env, "KIMI_CREW_TTS_ENABLED") !== "false",
    turnDetection,
    ttsTimeoutMs: positiveNumber(optionalEnvironment(env, "KIMI_CREW_TTS_TIMEOUT_MS") ?? "1500", "KIMI_CREW_TTS_TIMEOUT_MS"),
    database: optionalEnvironment(env, "KIMI_CREW_DB") ?? ".crew/crew.db",
    repositoriesFile: requiredEnvironment(env, "KIMI_CREW_REPOSITORIES"),
    ...(optionalEnvironment(env, "KIMI_CREW_VOICE_REPOSITORY") === undefined
      ? {}
      : { repositoryId: optionalEnvironment(env, "KIMI_CREW_VOICE_REPOSITORY")! }),
  };
}

export function selectVoiceRepository(repositories: readonly RepositoryScope[], repositoryId?: string): RepositoryScope {
  if (repositoryId === undefined) {
    return repositories[0]!;
  }
  const repository = repositories.find((candidate) => candidate.id === repositoryId);
  if (repository === undefined) {
    throw new Error(`KIMI_CREW_VOICE_REPOSITORY does not match an allowed repository: ${repositoryId}`);
  }
  return repository;
}

export default defineAgent({
  prewarm: async (proc) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx) => {
    const config = resolveVoiceAgentEnvironment();
    await ctx.connect();
    const localParticipant = ctx.room.localParticipant;
    if (!localParticipant) {
      throw new Error("LiveKit local participant is unavailable after connection");
    }

    const repositories = loadRepositories(config.repositoriesFile);
    const defaultRepository = selectVoiceRepository(repositories, config.repositoryId);
    const participant = await awaitParticipantContext(ctx.room, () => ctx.waitForParticipant());
    if (config.database !== ":memory:") {
      mkdirSync(dirname(resolve(config.database)), { recursive: true });
    }
    const coordinator = new Coordinator(config.database);
    const voiceStore = new VoiceStore(config.database);
    const control = new CoordinatorControl(coordinator, undefined, { repositories });
    const vad = ctx.proc.userData.vad instanceof silero.VAD
      ? ctx.proc.userData.vad
      : await silero.VAD.load();
    const stt = new openai.STT({
      apiKey: config.openAIApiKey,
      model: config.sttModel,
      ...(config.openAIBaseURL === undefined ? {} : { baseURL: config.openAIBaseURL }),
      useRealtime: false,
    });
    const tts = config.ttsEnabled
      ? new openai.TTS({
          apiKey: config.openAIApiKey,
          model: config.ttsModel,
          voice: config.ttsVoice,
          ...(config.openAIBaseURL === undefined ? {} : { baseURL: config.openAIBaseURL }),
        })
      : undefined;
    const provider: VoiceProviderConfiguration = {
      livekitUrl: config.livekitUrl,
      sttProvider: "openai",
      sttModel: config.sttModel,
      turnDetection: config.turnDetection,
      ...(tts === undefined ? {} : { ttsProvider: "openai", ttsModel: config.ttsModel }),
    };
    const session = new AgentSession({
      vad,
      stt,
      ...(tts === undefined ? {} : { tts }),
      turnHandling: {
        turnDetection: config.turnDetection,
        preemptiveGeneration: { enabled: false },
      },
    });

    let runtime: LiveKitVoiceRuntime<SpeechHandle>;
    const voiceCoordinator = new VoiceCoordinator({
      control,
      store: voiceStore,
      defaultRepository,
      ttsEnabled: tts !== undefined,
      ttsTimeoutMs: config.ttsTimeoutMs,
      ...(tts === undefined ? {} : {
        speak: async (text: string, context: { utteranceId: string }) => {
          await runtime.scheduleSpeech(context.utteranceId, text);
        },
      }),
    });
    runtime = new LiveKitVoiceRuntime<SpeechHandle>({
      coordinator: voiceCoordinator,
      provider,
      actor: participant.actor,
      ...(participant.taskId === undefined ? {} : { activeTaskId: participant.taskId }),
      speechHandledByCoordinator: true,
      observe: (event) => observeVoiceRuntimeEvent(voiceStore, event),
      publish: async (event) => {
        await localParticipant.publishData(new TextEncoder().encode(JSON.stringify(event)), {
          reliable: true,
          topic: VOICE_TEXT_TOPIC,
        });
      },
      session: {
        say: (text) => session.say(text, { allowInterruptions: true, addToChatCtx: false }),
        interrupt: (options) => session.interrupt(options),
        waitForPlayout: (handle) => handle.waitForPlayout(),
        commitUserTurn: () => session.commitUserTurn(),
        clearUserTurn: () => session.clearUserTurn(),
      },
    });

    const updateParticipant = (updated: Participant) => {
      const context = parseParticipantContext(updated);
      if (context === undefined) {
        return;
      }
      participant.actor = context.actor;
      runtime.setActor(context.actor);
      if (context.taskId !== undefined) {
        participant.taskId = context.taskId;
        runtime.setActiveTaskId(context.taskId);
      }
    };
    const onParticipantMetadata = (_metadata: string | undefined, updated: Participant) => updateParticipant(updated);
    ctx.room.on(RoomEvent.ParticipantConnected, updateParticipant);
    ctx.room.on(RoomEvent.ParticipantMetadataChanged, onParticipantMetadata);

    let speechStartedAt: string | undefined;
    let transcriptionStartedAt: string | undefined;
    let endpointAt: string | undefined;
    session.on(AgentSessionEventTypes.UserStateChanged, (event) => {
      if (event.newState === "speaking") {
        speechStartedAt = new Date(event.speechTimestamp ?? event.createdAt).toISOString();
        transcriptionStartedAt = undefined;
        endpointAt = undefined;
        void runtime.interrupt(undefined, "user_speech").catch((error: unknown) => {
          console.error("Voice interruption failed", error);
        });
        return;
      }
      if (event.oldState === "speaking") {
        endpointAt = new Date(event.speechTimestamp ?? event.createdAt).toISOString();
      }
    });
    session.on(AgentSessionEventTypes.OverlappingSpeech, (event) => {
      if (!event.isInterruption) {
        return;
      }
      void runtime.interrupt(undefined, "overlapping_speech").catch((error: unknown) => {
        console.error("Voice interruption failed", error);
      });
    });
    session.on(AgentSessionEventTypes.UserInputTranscribed, (event) => {
      transcriptionStartedAt ??= new Date(event.createdAt).toISOString();
      if (event.isFinal) {
        endpointAt ??= new Date(event.createdAt).toISOString();
      }
      const taskId = runtime.getActiveTaskId();
      void runtime.onUserInputTranscribed({
        utteranceId: event.itemId ?? "active-turn",
        transcript: event.transcript,
        isFinal: event.isFinal,
        createdAt: event.createdAt,
        ...(taskId === undefined ? {} : { taskId }),
      }).catch((error: unknown) => {
        console.error("Voice transcription event failed", error);
      });
    });

    const agent = voice.Agent.create({
      instructions: "Submit final transcripts to Kimi Crew and acknowledge the persisted result.",
      vad,
      stt,
      llm: null,
      tts: tts ?? null,
      turnHandling: {
        turnDetection: config.turnDetection,
        endpointing: {},
        interruption: {},
        preemptiveGeneration: { enabled: false },
      },
      onUserTurnCompleted: async (_turnContext, _chatContext, newMessage) => {
        const utteranceId = runtime.consumeTurnUtteranceId(newMessage.id);
        try {
          const taskId = runtime.getActiveTaskId();
          await runtime.handleFinalTranscript({
            utteranceId,
            transcript: newMessage.textContent ?? "",
            actor: participant.actor,
            endpointAt: endpointAt ?? new Date().toISOString(),
            ...(speechStartedAt === undefined ? {} : { speechStartedAt }),
            ...(transcriptionStartedAt === undefined ? {} : { transcriptionStartedAt }),
            ...(taskId === undefined ? {} : { taskId }),
            provider,
          });
          const selectedTaskId = runtime.getActiveTaskId();
          if (selectedTaskId !== undefined) {
            participant.taskId = selectedTaskId;
          }
        } catch (error) {
          try {
            await runtime.reportError(utteranceId, error, runtime.getActiveTaskId());
          } catch (publishError) {
            console.error("Voice failure publication failed", publishError);
          }
          throw error;
        } finally {
          speechStartedAt = undefined;
          transcriptionStartedAt = undefined;
          endpointAt = undefined;
        }
        throw new StopResponse();
      },
    });

    for (const method of VOICE_RPC_METHODS) {
      localParticipant.registerRpcMethod(method, async (data) => {
        if (method === "interrupt") return runtime.handleInterrupt(data.payload);
        if (method === "select_task" || method === "clear_task") {
          const details = JSON.parse(data.payload || "{}") as { taskId?: unknown } | null;
          const taskId = typeof details?.taskId === "string" ? details.taskId : undefined;
          if (method === "select_task") {
            if (!taskId?.trim()) throw new Error("taskId is required");
            participant.taskId = taskId.trim();
            runtime.setActiveTaskId(taskId);
            return JSON.stringify({ taskId: participant.taskId });
          }
          delete participant.taskId;
          runtime.clearActiveTaskId();
          return JSON.stringify({ taskId: null });
        }
        return runtime.handleManualTurn(method, data.payload);
      });
    }
    ctx.addShutdownCallback(async () => {
      ctx.room.off(RoomEvent.ParticipantConnected, updateParticipant);
      ctx.room.off(RoomEvent.ParticipantMetadataChanged, onParticipantMetadata);
      for (const method of VOICE_RPC_METHODS) {
        localParticipant.unregisterRpcMethod(method);
      }
      await session.close();
      await stt.close();
      if (tts !== undefined) {
        await tts.close();
      }
      voiceStore.close();
      coordinator.close();
    });

    await runtime.start();
    await session.start({ agent, room: ctx.room });
  },
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const livekitUrl = requiredEnvironment(process.env, "LIVEKIT_URL");
  const apiKey = optionalEnvironment(process.env, "LIVEKIT_API_KEY") ?? optionalEnvironment(process.env, "LIVEKIT_KEY");
  const apiSecret = optionalEnvironment(process.env, "LIVEKIT_API_SECRET") ?? optionalEnvironment(process.env, "LIVEKIT_SECRET");
  if (!apiKey || !apiSecret) {
    throw new Error("LIVEKIT_API_KEY and LIVEKIT_API_SECRET (or LIVEKIT_KEY and LIVEKIT_SECRET) are required");
  }
  cli.runApp(new ServerOptions({
    agent: fileURLToPath(import.meta.url),
    agentName: optionalEnvironment(process.env, "LIVEKIT_AGENT_NAME") ?? DEFAULT_AGENT_NAME,
    wsURL: livekitUrl,
    apiKey,
    apiSecret,
  }));
}

function requiredEnvironment(env: NodeJS.ProcessEnv, name: string): string {
  const value = optionalEnvironment(env, name);
  if (value === undefined) {
    throw new Error(`${name} is required`);
  }
  return value;
}

function optionalEnvironment(env: NodeJS.ProcessEnv, name: string): string | undefined {
  return env[name]?.trim() || undefined;
}

function positiveNumber(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
  return parsed;
}

function loadRepositories(filename: string): RepositoryScope[] {
  const value: unknown = JSON.parse(readFileSync(resolve(filename), "utf8"));
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error("Repository configuration must be a non-empty JSON array");
  }
  const ids = new Set<string>();
  return value.map((entry): RepositoryScope => {
    if (!entry || typeof entry !== "object") {
      throw new Error("Every repository configuration entry must be an object");
    }
    const candidate = entry as Record<string, unknown>;
    if (
      typeof candidate.id !== "string" || !candidate.id.trim()
      || typeof candidate.root !== "string" || !candidate.root.trim()
      || typeof candidate.defaultBranch !== "string" || !candidate.defaultBranch.trim()
      || !Array.isArray(candidate.writablePaths)
      || candidate.writablePaths.some((path) => typeof path !== "string" || !path.trim())
      || ids.has(candidate.id)
    ) {
      throw new Error("Invalid or duplicate repository configuration entry");
    }
    ids.add(candidate.id);
    return {
      id: candidate.id,
      root: resolve(candidate.root),
      defaultBranch: candidate.defaultBranch,
      writablePaths: [...candidate.writablePaths] as string[],
    };
  });
}

async function awaitParticipantContext(
  room: Room,
  waitForParticipant: () => Promise<RemoteParticipant>,
): Promise<VoiceParticipantContext> {
  const existing = participantContext(room.remoteParticipants.values());
  if (existing !== undefined) {
    return existing;
  }
  return new Promise<VoiceParticipantContext>((resolveContext, reject) => {
    const check = (participant: Participant): boolean => {
      const context = parseParticipantContext(participant);
      if (context === undefined) {
        return false;
      }
      cleanup();
      resolveContext(context);
      return true;
    };
    const onConnected = (participant: RemoteParticipant) => {
      check(participant);
    };
    const onMetadata = (_metadata: string | undefined, participant: Participant) => {
      check(participant);
    };
    const cleanup = () => {
      room.off(RoomEvent.ParticipantConnected, onConnected);
      room.off(RoomEvent.ParticipantMetadataChanged, onMetadata);
    };
    room.on(RoomEvent.ParticipantConnected, onConnected);
    room.on(RoomEvent.ParticipantMetadataChanged, onMetadata);
    void waitForParticipant().then(check, (error: unknown) => {
      cleanup();
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

function participantContext(participants: Iterable<Participant>): VoiceParticipantContext | undefined {
  for (const participant of participants) {
    const context = parseParticipantContext(participant);
    if (context !== undefined) {
      return context;
    }
  }
  return undefined;
}

function parseParticipantContext(participant: Participant): VoiceParticipantContext | undefined {
  if (!participant.metadata) {
    return undefined;
  }
  try {
    const metadata = JSON.parse(participant.metadata) as Record<string, unknown>;
    const actor = typeof metadata.actor === "string" && metadata.actor.trim()
      ? metadata.actor.trim()
      : typeof metadata.userIdentity === "string" && metadata.userIdentity.trim()
        ? metadata.userIdentity.trim()
        : undefined;
    if (actor === undefined) {
      return undefined;
    }
    const taskId = typeof metadata.taskId === "string" && metadata.taskId.trim()
      ? metadata.taskId.trim()
      : undefined;
    return { actor, ...(taskId === undefined ? {} : { taskId }) };
  } catch {
    return undefined;
  }
}
