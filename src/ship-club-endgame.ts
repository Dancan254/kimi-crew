import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type ShipClubEvidence,
  type Specification,
  type WorkerAssignment,
  type WorkerResult,
} from "./contracts.js";
import { CrewError, ValidationError } from "./errors.js";
import { stableHash } from "./ids.js";
import { validateEvidence } from "./ship-club.js";
import type { WorkerAdapter, WorkerRunOptions } from "./worker.js";

export interface ShipClubEndgameRequest {
  assignment: WorkerAssignment;
  specification: Specification;
  observedEvidence: ShipClubEvidence;
}

export interface ShipClubEndgameResult {
  workerResult: WorkerResult;
  evidence: ShipClubEvidence;
  artifactDirectory: string;
  pluginVersion: string;
}

export interface ShipClubEndgameGate {
  readonly identity: string;
  run(request: ShipClubEndgameRequest, options?: WorkerRunOptions): Promise<ShipClubEndgameResult>;
}

export interface ShipClubEndgameVerifierOptions {
  worker: WorkerAdapter;
  pluginRoot: string;
  artifactRoot: string;
  expectedVersion: string;
}

export class ShipClubEndgameVerifier implements ShipClubEndgameGate {
  readonly identity: string;
  private readonly options: ShipClubEndgameVerifierOptions;

  constructor(options: ShipClubEndgameVerifierOptions) {
    this.options = options;
    this.identity = options.worker.identity;
    if (!options.pluginRoot.trim() || !options.artifactRoot.trim() || !options.expectedVersion.trim()) {
      throw new ValidationError("Ship Club plugin root, artifact root, and expected version are required");
    }
  }

  async run(request: ShipClubEndgameRequest, options: WorkerRunOptions = {}): Promise<ShipClubEndgameResult> {
    const plugin = await readPlugin(this.options.pluginRoot, this.options.expectedVersion);
    const artifactDirectory = resolve(
      this.options.artifactRoot,
      safeSegment(request.assignment.taskId),
      `attempt-${request.assignment.attempt}`,
    );
    await mkdir(artifactDirectory, { recursive: true });
    const specificationPath = join(artifactDirectory, "specification.json");
    const evidencePath = join(artifactDirectory, "evidence.json");
    const observedEvidencePath = join(artifactDirectory, "observed-evidence.json");
    const seed = seedEvidence(request.specification, request.observedEvidence);
    await Promise.all([
      writeFile(specificationPath, `${JSON.stringify(request.specification, null, 2)}\n`, { flag: "w" }),
      writeFile(evidencePath, `${JSON.stringify(seed, null, 2)}\n`, { flag: "w" }),
      writeFile(observedEvidencePath, `${JSON.stringify(request.observedEvidence, null, 2)}\n`, { flag: "w" }),
    ]);

    const assignment: WorkerAssignment = {
      ...request.assignment,
      objective: `Run the real Ship Club ${plugin.version} Endgame gate for ${request.specification.id}`,
      inputContext: [
        ...request.assignment.inputContext,
        "Invoke the ship-club-kimi:endgame skill and follow its verification requirements.",
        `Specification path: ${specificationPath}`,
        `Evidence document to update: ${evidencePath}`,
        `Kimi Crew independently observed reference evidence: ${observedEvidencePath}`,
        "Inspect the actual candidate diff and rerun every approved acceptance check and relevant broader suite.",
        "Only the designated evidence document may be written. Do not modify implementation, tests, specifications, or Git history.",
        `Ship Club plugin: ${plugin.name} ${plugin.version}`,
      ],
      writableScope: [evidencePath],
      requiredSkills: [...new Set([...request.assignment.requiredSkills, "ship-club-kimi:endgame"])],
      allowedTools: [...new Set([...request.assignment.allowedTools, "read-only", "verification", "evidence-write"])],
    };
    options.onActivity?.({ kind: "SESSION", summary: `Running Ship Club ${plugin.version} Endgame` });
    const workerResult = await this.options.worker.run(assignment, options);
    if (workerResult.outcome !== "COMPLETED" || workerResult.blockers.length > 0) {
      throw new CrewError("Ship Club Endgame did not complete cleanly", "SHIP_CLUB_ENDGAME_NOT_CLEAN", "verification");
    }

    let value: unknown;
    try {
      value = JSON.parse(await readFile(evidencePath, "utf8"));
    } catch (error) {
      throw new CrewError(
        `Ship Club Endgame did not produce readable evidence: ${error instanceof Error ? error.message : String(error)}`,
        "SHIP_CLUB_ENDGAME_EVIDENCE_MISSING",
        "verification",
      );
    }
    const evidence = validateEvidence(value, request.specification);
    if (evidence.status !== "verified" || evidence.review.status !== "clean"
      || evidence.checks.length === 0 || evidence.checks.some((check) => check.status !== "passed" || check.exit_code !== 0)
      || evidence.criteria.some((criterion) => criterion.status !== "verified")) {
      throw new CrewError("Ship Club Endgame did not return a verified verdict", "SHIP_CLUB_ENDGAME_NOT_VERIFIED", "verification");
    }
    return {
      workerResult: {
        ...workerResult,
        observations: [
          ...workerResult.observations,
          `Ship Club ${plugin.version} returned verified. Evidence: ${evidencePath}`,
        ],
      },
      evidence,
      artifactDirectory,
      pluginVersion: plugin.version,
    };
  }
}

function seedEvidence(specification: Specification, observed: ShipClubEvidence): ShipClubEvidence {
  return {
    schema_version: "1.0",
    spec_id: specification.id,
    status: "in_progress",
    criteria: specification.acceptance_criteria.map((criterion) => ({ id: criterion.id, status: "unverified", evidence: [] })),
    checks: [],
    review: { status: "not_run", findings: [] },
    ...(observed.baseline ? { baseline: observed.baseline } : {}),
  };
}

async function readPlugin(root: string, expectedVersion: string): Promise<{ name: string; version: string }> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(root, "kimi.plugin.json"), "utf8"));
  } catch (error) {
    throw new CrewError(
      `Ship Club plugin manifest could not be read: ${error instanceof Error ? error.message : String(error)}`,
      "SHIP_CLUB_PLUGIN_UNAVAILABLE",
      "validation",
    );
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ValidationError("Ship Club plugin manifest must be an object");
  }
  const manifest = value as Record<string, unknown>;
  if (manifest.name !== "ship-club-kimi" || typeof manifest.version !== "string") {
    throw new ValidationError("Ship Club plugin manifest has an invalid name or version");
  }
  if (manifest.version !== expectedVersion) {
    throw new CrewError(
      `Ship Club plugin version ${manifest.version} does not match pinned version ${expectedVersion}`,
      "SHIP_CLUB_PLUGIN_VERSION_MISMATCH",
      "validation",
    );
  }
  return { name: manifest.name, version: manifest.version };
}

function safeSegment(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 80);
  return `${cleaned || "task"}-${stableHash(value).slice(0, 12)}`;
}
