import { join, resolve } from "node:path";
import { CommitService } from "./commit.js";
import type { CoordinatorControl } from "./coordinator-control.js";
import { CoordinatorCommitPersistence, CoordinatorDeliveryState } from "./coordinator-delivery.js";
import type { Coordinator } from "./coordinator.js";
import { GhCliGitHubGateway, GitCliTransport, resolveGitHubRepository } from "./delivery-adapters.js";
import { DeliveryService } from "./delivery.js";
import { KimiExecutionPlanner } from "./execution-planner.js";
import { TaskExecutionService } from "./execution-service.js";
import { KimiAcpAdapter, type KimiPermissionDecision } from "./adapters/kimi-acp.js";
import { KimiAcpWorkerSessionFactory, KimiWorkerAdapter } from "./kimi-worker.js";
import { ProcessRunner } from "./process.js";
import { ShipClubEndgameVerifier } from "./ship-club-endgame.js";
import type { ActiveWorkerSessionRegistry } from "./steering.js";

export function createExecutionRuntime(
  env: NodeJS.ProcessEnv,
  coordinator: Coordinator,
  control: CoordinatorControl,
  registry: ActiveWorkerSessionRegistry,
): TaskExecutionService | undefined {
  if (!["1", "true", "yes"].includes(env.KIMI_CREW_EXECUTION?.trim().toLowerCase() ?? "")) return undefined;
  const runner = new ProcessRunner();
  const command = env.KIMI_CREW_KIMI_COMMAND?.trim() || "kimi";
  const kimiEnvironment = { ...env, KIMI_CODE_WATCH: env.KIMI_CODE_WATCH ?? "0" };
  const workerTimeoutMs = positiveInteger(env.KIMI_CREW_WORKER_TIMEOUT_MS, 600_000);
  const verificationTimeoutMs = positiveInteger(env.KIMI_CREW_VERIFICATION_TIMEOUT_MS, 180_000);
  const plannerTimeoutMs = positiveInteger(env.KIMI_CREW_PLANNER_TIMEOUT_MS, 180_000);
  const shipClubRootValue = env.KIMI_CREW_SHIP_CLUB_ROOT?.trim();
  const shipClubVersion = env.KIMI_CREW_SHIP_CLUB_VERSION?.trim();
  if (Boolean(shipClubRootValue) !== Boolean(shipClubVersion)) {
    throw new Error("KIMI_CREW_SHIP_CLUB_ROOT and KIMI_CREW_SHIP_CLUB_VERSION must be configured together");
  }
  const plannerAcp = new KimiAcpAdapter({ command, env: kimiEnvironment, onPermission: denyPermission });
  const workerAcp = new KimiAcpAdapter({ command, env: kimiEnvironment, onPermission: allowBoundedWorkerPermission });
  const reviewerAcp = new KimiAcpAdapter({ command, env: kimiEnvironment, onPermission: denyPermission });
  const planner = new KimiExecutionPlanner({
    factory: new KimiAcpWorkerSessionFactory(plannerAcp),
    timeoutMs: plannerTimeoutMs,
  });
  const worker = new KimiWorkerAdapter({
    factory: new KimiAcpWorkerSessionFactory(workerAcp),
    identity: "kimi-code-implementation",
    registry,
  });
  const reviewer = new KimiWorkerAdapter({
    factory: new KimiAcpWorkerSessionFactory(reviewerAcp),
    identity: "kimi-code-independent-reviewer",
  });
  let endgameAcp: KimiAcpAdapter | undefined;
  let endgame: ShipClubEndgameVerifier | undefined;
  if (shipClubRootValue && shipClubVersion) {
    const shipClubRoot = resolve(shipClubRootValue);
    const artifactRoot = resolve(env.KIMI_CREW_SHIP_CLUB_ARTIFACT_ROOT?.trim() || ".crew/ship-club");
    endgameAcp = new KimiAcpAdapter({
      command,
      args: ["--skills-dir", join(shipClubRoot, "adapters/kimi/skills"), "--add-dir", artifactRoot, "acp"],
      env: kimiEnvironment,
      onPermission: allowBoundedWorkerPermission,
    });
    endgame = new ShipClubEndgameVerifier({
      worker: new KimiWorkerAdapter({
        factory: new KimiAcpWorkerSessionFactory(endgameAcp),
        identity: "ship-club-kimi-endgame",
      }),
      pluginRoot: shipClubRoot,
      artifactRoot,
      expectedVersion: shipClubVersion,
    });
  }
  const state = new CoordinatorDeliveryState(coordinator);
  const commit = new CommitService({
    state,
    persistence: new CoordinatorCommitPersistence(coordinator),
    processRunner: runner,
    configuredSecrets: configuredSecrets(env),
  });
  return new TaskExecutionService({
    coordinator,
    events: control,
    planner,
    worker,
    reviewer,
    ...(endgame ? { endgame } : {}),
    commit,
    processRunner: runner,
    workerTimeoutMs,
    verificationTimeoutMs,
    ...(env.KIMI_CREW_WORKTREE_PARENT?.trim() ? { worktreeParentDirectory: env.KIMI_CREW_WORKTREE_PARENT.trim() } : {}),
    resolveRepository: (task) => resolveGitHubRepository(task, {
      runner,
      ...(env.KIMI_CREW_GITHUB_REPOSITORY?.trim() ? { override: env.KIMI_CREW_GITHUB_REPOSITORY.trim() } : {}),
    }),
    deliveryFactory: (task, repository) => new DeliveryService({
      github: new GhCliGitHubGateway({ runner, cwd: task.repository.root }),
      git: new GitCliTransport(task.repository.root, { runner }),
      state,
      policy: [repository],
      configuredSecrets: configuredSecrets(env),
    }),
    onUpdate: (task) => control.publishTaskUpdated(task),
    onClose: async () => {
      await Promise.allSettled([
        plannerAcp.close(),
        workerAcp.close(),
        reviewerAcp.close(),
        ...(endgameAcp ? [endgameAcp.close()] : []),
      ]);
    },
    logger: (message) => console.log(message),
  });
}

export function denyPermission(): KimiPermissionDecision {
  return { outcome: "cancelled" };
}

export function allowBoundedWorkerPermission(request: Record<string, unknown>): KimiPermissionDecision {
  const serialized = JSON.stringify(request).toLowerCase();
  const denied = [
    /\bgit\s+(?:commit|push|merge|rebase|reset|clean|checkout|switch|remote)\b/u,
    /\bgh\s+(?:pr|release|repo|api)\b/u,
    /\b(?:npm|pnpm|yarn)\s+publish\b/u,
    /\b(?:docker|podman)\s+push\b/u,
    /\b(?:kubectl|helm|terraform|ansible|ssh|scp|rsync|sudo)\b/u,
    /\brm\s+-[a-z]*[rf][a-z]*\b/u,
    /\b(?:mkfs|shutdown|reboot|mount|umount)\b/u,
  ];
  if (denied.some((pattern) => pattern.test(serialized))) return denyPermission();
  const options = Array.isArray(request.options) ? request.options : [];
  const candidates = options.flatMap((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return [];
    const option = value as Record<string, unknown>;
    const optionId = typeof option.optionId === "string" ? option.optionId : typeof option.id === "string" ? option.id : undefined;
    return optionId ? [{ optionId, label: `${optionId} ${typeof option.name === "string" ? option.name : ""} ${typeof option.kind === "string" ? option.kind : ""}`.toLowerCase() }] : [];
  });
  const allowed = (option: { label: string }) => /allow|approve|accept/u.test(option.label);
  const selected = candidates.find((option) => allowed(option) && option.label.includes("once"))
    ?? candidates.find((option) => allowed(option));
  return selected ? { outcome: "selected", optionId: selected.optionId } : denyPermission();
}

function configuredSecrets(env: NodeJS.ProcessEnv): string[] {
  return [env.OPENAI_API_KEY, env.GITHUB_TOKEN, env.GH_TOKEN].filter((value): value is string => Boolean(value?.trim()));
}

function positiveInteger(value: string | undefined, fallback: number): number {
  if (!value?.trim()) return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 3_600_000) throw new Error("Execution timeouts must be integers from 1 to 3600000");
  return parsed;
}
