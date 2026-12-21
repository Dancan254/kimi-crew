import { mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { RepositoryScope, SteeringIntent } from "./contracts.js";
import { startControlApi, type ControlApiServer, type VoiceApiOptions } from "./control-api.js";
import { CoordinatorControl } from "./coordinator-control.js";
import { Coordinator } from "./coordinator.js";
import { createExecutionRuntime } from "./execution-runtime.js";
import type { TaskExecutionService } from "./execution-service.js";
import { stableHash } from "./ids.js";
import { ActiveWorkerSessionRegistry, SteeringService } from "./steering.js";
import type { VoiceProviderConfiguration } from "./voice-contracts.js";
import { VoiceCoordinator } from "./voice-coordinator.js";
import { OpenAISpeechProvider } from "./voice-openai.js";
import { VoiceStore } from "./voice-store.js";
import { VoiceTokenService } from "./voice-token.js";
import { VOICE_WEBSOCKET_PATH, WebSocketVoiceService } from "./voice-websocket.js";

const CLI_ACTOR = "cli";
const CLI_HUMAN_ACTOR = "cli-human";
const USAGE = `Usage:
  kimi-crew serve
  kimi-crew demo
  kimi-crew list
  kimi-crew status <taskId>
  kimi-crew steer <taskId> <steer|queue|cancel|status> [instruction]
  kimi-crew approve <approvalId>

Environment:
  KIMI_CREW_DB       SQLite database path (default: .crew/crew.db)
  KIMI_CREW_TOKEN    Required bearer token for serve
  KIMI_CREW_REPOSITORIES
                     Required JSON file containing allowed RepositoryScope entries
  KIMI_CREW_HOST     Listen host for serve (default: 127.0.0.1)
  KIMI_CREW_PORT     Listen port for serve (default: 0, an available port)
  KIMI_CREW_EXECUTION
                     Set to true to run intake through Kimi planning, isolated implementation,
                     independent review, and approval-gated commit/PR delivery
  KIMI_CREW_KIMI_COMMAND
                     Kimi Code executable for ACP sessions (default: kimi)
  KIMI_CREW_GITHUB_REPOSITORY
                     Optional owner/name override; otherwise use each repository's GitHub origin
  KIMI_CREW_WORKER_TIMEOUT_MS / KIMI_CREW_PLANNER_TIMEOUT_MS
  KIMI_CREW_VERIFICATION_TIMEOUT_MS / KIMI_CREW_WORKTREE_PARENT
                     Optional bounded execution and verification configuration
  KIMI_CREW_VOICE_TOKEN
                     Optional bearer token for voice-only steering and transcripts
  KIMI_CREW_VOICE_TRANSPORT
                     websocket (default with OPENAI_API_KEY) or livekit
  OPENAI_API_KEY     Required for local WebSocket speech-to-text and TTS
  OPENAI_BASE_URL / OPENAI_STT_MODEL / OPENAI_TTS_MODEL / OPENAI_TTS_VOICE
                     Optional OpenAI-compatible speech configuration
  LIVEKIT_URL        LiveKit WebSocket URL for KIMI_CREW_VOICE_TRANSPORT=livekit
  LIVEKIT_API_KEY / LIVEKIT_API_SECRET
                     LiveKit credentials for the LiveKit transport
                     (LIVEKIT_KEY / LIVEKIT_SECRET are accepted aliases)
  KIMI_CREW_VOICE_REPOSITORY
                     Default voice repository ID (default: first allowlisted repo)
  KIMI_CREW_VOICE_AGENT
                     LiveKit agent dispatch name (default: kimi-crew-voice)
  KIMI_CREW_TTS_ENABLED
                     Set to false to disable spoken provider output
  KIMI_CREW_TURN_DETECTION
                     vad (default), manual, or stt (LiveKit only)`;

interface ReferenceDemoModule {
  runReferenceDemo?: (options?: { logger?: (message: string) => void }) => unknown;
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const [command, ...args] = argv;
  switch (command) {
    case "serve":
      requireNoArguments(args, "serve");
      await serve(env);
      return;
    case "demo":
      requireNoArguments(args, "demo");
      await runDemo();
      return;
    case "list":
      requireNoArguments(args, "list");
      await withCoordinator(env, (coordinator) => printJson(coordinator.listTasks()));
      return;
    case "status": {
      const taskId = requiredArgument(args, 0, "taskId", "status <taskId>");
      requireExactArguments(args, 1, "status <taskId>");
      await withCoordinator(env, (coordinator) => {
        const task = coordinator.getTask(taskId);
        if (!task) {
          throw new Error(`Unknown task ${taskId}`);
        }
        printJson(task);
      });
      return;
    }
    case "steer":
      await steer(args, env);
      return;
    case "approve": {
      const approvalId = requiredArgument(args, 0, "approvalId", "approve <approvalId>");
      requireExactArguments(args, 1, "approve <approvalId>");
      await withCoordinator(env, (coordinator) => {
        const approval = coordinator.decideApproval({
          approvalId,
          decision: "APPROVED",
          actor: CLI_HUMAN_ACTOR,
          reason: "Explicit human approval from the CLI",
        });
        printJson(approval);
      });
      return;
    }
    case "help":
    case "--help":
    case "-h":
      requireNoArguments(args, command);
      console.log(USAGE);
      return;
    case undefined:
      throw new Error(`A command is required.\n${USAGE}`);
    default:
      throw new Error(`Unknown command ${command}.\n${USAGE}`);
  }
}

async function serve(env: NodeJS.ProcessEnv): Promise<void> {
  const token = env.KIMI_CREW_TOKEN?.trim();
  if (!token) {
    throw new Error("KIMI_CREW_TOKEN is required for serve");
  }
  const repositories = loadRepositories(env.KIMI_CREW_REPOSITORIES);
  const coordinator = openCoordinator(env);
  let api: ControlApiServer;
  let voiceStore: VoiceStore | undefined;
  let execution: TaskExecutionService | undefined;
  try {
    const registry = new ActiveWorkerSessionRegistry();
    const steering = new SteeringService(coordinator, registry);
    const control = new CoordinatorControl(coordinator, steering, { repositories });
    execution = createExecutionRuntime(env, coordinator, control, registry);
    const voice = configureVoice(env, control, repositories);
    voiceStore = voice?.store;
    const voiceToken = env.KIMI_CREW_VOICE_TOKEN?.trim();
    api = await startControlApi({
      control,
      token,
      commandCenter: true,
      ...(voiceToken ? { voiceToken } : {}),
      ...(voice?.options === undefined ? {} : { voice: voice.options }),
      ...(voice?.webSocket === undefined ? {} : { webSocketVoice: voice.webSocket }),
      host: env.KIMI_CREW_HOST?.trim() || "127.0.0.1",
      port: parsePort(env.KIMI_CREW_PORT),
    });
    execution?.start();
  } catch (error) {
    await execution?.close();
    voiceStore?.close();
    coordinator.close();
    throw error;
  }

  try {
    console.log(`Control API listening on ${api.url}`);
    await new Promise<void>((resolveSignal) => {
      const shutdown = () => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        resolveSignal();
      };
      process.once("SIGINT", shutdown);
      process.once("SIGTERM", shutdown);
    });
  } finally {
    await execution?.close();
    try {
      await api.close();
    } finally {
      voiceStore?.close();
      coordinator.close();
    }
  }
}

function configureVoice(
  env: NodeJS.ProcessEnv,
  control: CoordinatorControl,
  repositories: readonly RepositoryScope[],
): { options?: VoiceApiOptions; webSocket?: WebSocketVoiceService; store: VoiceStore } | undefined {
  const transport = env.KIMI_CREW_VOICE_TRANSPORT?.trim() || (env.OPENAI_API_KEY?.trim() ? "websocket" : "livekit");
  if (transport !== "websocket" && transport !== "livekit") {
    throw new Error("KIMI_CREW_VOICE_TRANSPORT must be websocket or livekit");
  }
  const wsUrl = env.LIVEKIT_URL?.trim();
  const apiKey = env.LIVEKIT_API_KEY?.trim() || env.LIVEKIT_KEY?.trim();
  const apiSecret = env.LIVEKIT_API_SECRET?.trim() || env.LIVEKIT_SECRET?.trim();
  if (transport === "livekit" && (!wsUrl || !apiKey || !apiSecret)) {
    if (env.KIMI_CREW_VOICE_TRANSPORT?.trim() === "livekit") {
      throw new Error("LiveKit voice requires LIVEKIT_URL, LIVEKIT_API_KEY, and LIVEKIT_API_SECRET");
    }
    return undefined;
  }
  const repositoryId = env.KIMI_CREW_VOICE_REPOSITORY?.trim();
  const defaultRepository = repositoryId
    ? repositories.find((repository) => repository.id === repositoryId)
    : repositories[0];
  if (!defaultRepository) {
    throw new Error(repositoryId
      ? `KIMI_CREW_VOICE_REPOSITORY ${repositoryId} is not allowlisted`
      : "At least one allowlisted repository is required for voice");
  }
  const configuredTurnDetection = env.KIMI_CREW_TURN_DETECTION?.trim() || "vad";
  if (configuredTurnDetection !== "vad" && configuredTurnDetection !== "manual" && configuredTurnDetection !== "stt") {
    throw new Error("KIMI_CREW_TURN_DETECTION must be vad, manual, or stt");
  }
  const turnDetection: VoiceProviderConfiguration["turnDetection"] = configuredTurnDetection;
  if (transport === "websocket" && turnDetection === "stt") {
    throw new Error("WebSocket voice supports manual or vad turn detection");
  }
  const ttsEnabled = env.KIMI_CREW_TTS_ENABLED?.trim() !== "false";
  const speechConfiguration = {
    sttProvider: "openai",
    sttModel: env.OPENAI_STT_MODEL?.trim() || "gpt-4o-mini-transcribe",
    ...(ttsEnabled
      ? { ttsProvider: "openai", ttsModel: env.OPENAI_TTS_MODEL?.trim() || "gpt-4o-mini-tts" }
      : {}),
    turnDetection,
  };
  const store = new VoiceStore(databaseFilename(env));
  try {
    if (transport === "websocket") {
      const openAIApiKey = env.OPENAI_API_KEY?.trim();
      if (!openAIApiKey) {
        throw new Error("OPENAI_API_KEY is required for WebSocket voice");
      }
      const provider: VoiceProviderConfiguration = {
        transport: "websocket",
        websocketUrl: env.KIMI_CREW_VOICE_WS_URL?.trim() || VOICE_WEBSOCKET_PATH,
        ...speechConfiguration,
      };
      const speech = new OpenAISpeechProvider({
        apiKey: openAIApiKey,
        ...(env.OPENAI_BASE_URL?.trim() ? { baseUrl: env.OPENAI_BASE_URL.trim() } : {}),
      });
      const webSocket = new WebSocketVoiceService({
        control,
        store,
        defaultRepository,
        provider,
        speech,
        ttsEnabled,
        ttsVoice: env.OPENAI_TTS_VOICE?.trim() || "alloy",
        ...(env.KIMI_CREW_VOICE_NETWORK?.trim() ? { network: env.KIMI_CREW_VOICE_NETWORK.trim() } : {}),
      });
      return { webSocket, store };
    }
    const provider: VoiceProviderConfiguration = {
      transport: "livekit",
      livekitUrl: wsUrl!,
      ...speechConfiguration,
    };
    const roomPrefix = "kimi-crew-";
    const tokens = new VoiceTokenService({
      apiKey: apiKey!,
      apiSecret: apiSecret!,
      allowedRoomPrefix: roomPrefix,
      agentName: env.KIMI_CREW_VOICE_AGENT?.trim() || "kimi-crew-voice",
    });
    const coordinator = new VoiceCoordinator({ control, store, defaultRepository, ttsEnabled });
    return {
      options: { wsUrl: wsUrl!, tokens, coordinator, store, roomPrefix, provider },
      store,
    };
  } catch (error) {
    store.close();
    throw error;
  }
}

async function runDemo(): Promise<void> {
  const referenceDemoPath = "./reference-demo.js";
  let module: ReferenceDemoModule;
  try {
    module = await import(referenceDemoPath) as ReferenceDemoModule;
  } catch (error) {
    throw new Error(`Unable to load the reference demo: ${errorMessage(error)}`);
  }
  if (typeof module.runReferenceDemo !== "function") {
    throw new Error("The reference demo does not export runReferenceDemo");
  }
  await module.runReferenceDemo({ logger: (message: string) => console.log(message) });
}

async function steer(args: readonly string[], env: NodeJS.ProcessEnv): Promise<void> {
  const taskId = requiredArgument(args, 0, "taskId", "steer <taskId> <steer|queue|cancel|status> [instruction]");
  const intent = parseIntent(requiredArgument(
    args,
    1,
    "intent",
    "steer <taskId> <steer|queue|cancel|status> [instruction]",
  ));
  if (args.length > 3) {
    throw new Error("Instruction must be passed as one quoted argument");
  }
  const suppliedInstruction = args[2]?.trim();
  const instruction = suppliedInstruction || defaultInstruction(intent);
  const clientKey = `cli-${stableHash({ taskId, intent, instruction, actor: CLI_ACTOR })}`;
  await withCoordinator(env, (coordinator) => {
    const steering = coordinator.steer({
      taskId,
      intent,
      instruction,
      clientKey,
      actor: CLI_ACTOR,
    });
    printJson(steering);
  });
}

function parseIntent(value: string): SteeringIntent {
  if (value === "steer" || value === "queue" || value === "cancel" || value === "status") {
    return value;
  }
  throw new Error("Steering intent must be steer, queue, cancel, or status");
}

function defaultInstruction(intent: SteeringIntent): string {
  switch (intent) {
    case "steer":
    case "queue":
      throw new Error(`An instruction is required for ${intent}`);
    case "cancel":
      return "Cancel requested by the CLI";
    case "status":
      return "Status requested by the CLI";
  }
}

async function withCoordinator<T>(env: NodeJS.ProcessEnv, operation: (coordinator: Coordinator) => T | Promise<T>): Promise<T> {
  const coordinator = openCoordinator(env);
  try {
    return await operation(coordinator);
  } finally {
    coordinator.close();
  }
}

function openCoordinator(env: NodeJS.ProcessEnv): Coordinator {
  const filename = databaseFilename(env);
  if (filename !== ":memory:") {
    mkdirSync(dirname(resolve(filename)), { recursive: true });
  }
  return new Coordinator(filename);
}

function databaseFilename(env: NodeJS.ProcessEnv): string {
  return env.KIMI_CREW_DB?.trim() || ".crew/crew.db";
}

function loadRepositories(filename: string | undefined): RepositoryScope[] {
  const path = filename?.trim();
  if (!path) {
    throw new Error("KIMI_CREW_REPOSITORIES is required for serve");
  }
  const value: unknown = JSON.parse(readFileSync(resolve(path), "utf8"));
  if (!Array.isArray(value)) {
    throw new Error("Repository configuration must be a JSON array");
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
      writablePaths: [...candidate.writablePaths],
    };
  });
}

function parsePort(value: string | undefined): number {
  if (!value?.trim()) {
    return 0;
  }
  const normalized = value.trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error("KIMI_CREW_PORT must be an integer from 0 to 65535");
  }
  const port = Number(normalized);
  if (!Number.isSafeInteger(port) || port > 65_535) {
    throw new Error("KIMI_CREW_PORT must be an integer from 0 to 65535");
  }
  return port;
}

function requiredArgument(args: readonly string[], index: number, name: string, usage: string): string {
  const value = args[index]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}. Usage: kimi-crew ${usage}`);
  }
  return value;
}

function requireExactArguments(args: readonly string[], count: number, usage: string): void {
  if (args.length !== count) {
    throw new Error(`Usage: kimi-crew ${usage}`);
  }
}

function requireNoArguments(args: readonly string[], command: string): void {
  requireExactArguments(args, 0, command);
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const entryPoint = process.argv[1];
if (entryPoint && import.meta.url === pathToFileURL(resolve(entryPoint)).href) {
  main().catch((error: unknown) => {
    console.error(`Error: ${errorMessage(error)}`);
    process.exitCode = 1;
  });
}
