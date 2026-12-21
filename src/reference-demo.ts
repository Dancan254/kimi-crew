import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONTRACT_VERSION,
  type CommandResult,
  type CompletionReport,
  type ShipClubEvidence,
  type Specification,
  type Task,
  type WorkerAssignment,
  type WorkerResult,
} from "./contracts.js";
import { Coordinator } from "./coordinator.js";
import { CrewError, ValidationError } from "./errors.js";
import { GitWorktreeManager } from "./git-worktree.js";
import { stableHash } from "./ids.js";
import { Orchestrator, type AcceptanceCheck, type OrchestrationResult } from "./orchestrator.js";
import { ProcessRunner, type CommandExecutor } from "./process.js";
import { assertSpecificationUnchanged, validateEvidence, validateSpecification } from "./ship-club.js";
import type { WorkerAdapter } from "./worker.js";

const GENERATOR_PATH = "src/main/java/dev/kimicrew/fixtures/urlshortener/ShortCodeGenerator.java";
const MODULE_DIRECTORY = fileURLToPath(new URL(".", import.meta.url));

export interface ReferenceDemoOptions {
  fixtureDirectory?: string;
  demoDirectory?: string;
  mavenExecutable?: string;
  mavenTimeoutMs?: number;
  removeWorktree?: boolean;
  logger?: (message: string) => void;
}

export interface ReferenceDemoResult {
  taskId: string;
  state: "AWAITING_HUMAN";
  version: number;
  task: Task;
  demoDirectory: string;
  repositoryPath: string;
  databasePath: string;
  worktreePath: string;
  evidenceDirectory: string;
  patchPath: string;
  changedFiles: string[];
  baseline: CommandResult[];
  verification: CommandResult[];
  endgameEvidence: ShipClubEvidence;
  report: CompletionReport;
}

const BROKEN_ALLOCATION = `    public String nextCode() {
        long next = sequence.get();
        awaitRaceWindow();
        sequence.set(next + 1);
        return encode(next);
    }

    private void awaitRaceWindow() {
        if (raceWindow == null) {
            return;
        }
        try {
            raceWindow.await();
        } catch (Exception exception) {
            throw new IllegalStateException("Race window interrupted", exception);
        }
    }
`;

const FIXED_ALLOCATION = `    public String nextCode() {
        long next = sequence.getAndIncrement();
        return encode(next);
    }
`;

class DeterministicFixtureWorker implements WorkerAdapter {
  readonly identity = "fixture-worker-deterministic-not-kimi";

  constructor(private readonly beforeRun: () => void) {}

  async run(assignment: WorkerAssignment): Promise<WorkerResult> {
    this.beforeRun();
    const worktree = requireWorktree(assignment);
    const sourcePath = join(worktree, GENERATOR_PATH);
    let source = await readFile(sourcePath, "utf8");
    source = replaceOnce(source, "import java.util.concurrent.CyclicBarrier;\n", "");
    source = replaceOnce(source, "import org.springframework.beans.factory.annotation.Value;\n", "");
    source = replaceOnce(source, "    private final CyclicBarrier raceWindow;\n\n", "");
    source = replaceOnce(
      source,
      `    public ShortCodeGenerator(@Value("\${url-shortener.race-window:false}") boolean raceWindowEnabled) {
        this.raceWindow = raceWindowEnabled ? new CyclicBarrier(2) : null;
    }

`,
      "",
    );
    source = replaceOnce(source, BROKEN_ALLOCATION, FIXED_ALLOCATION);
    await writeFile(sourcePath, source);
    return workerResult(assignment, {
      claims: ["Replaced non-atomic sequence read/write with AtomicLong.getAndIncrement"],
      observations: ["Changed only ShortCodeGenerator.java in the isolated fixture worktree"],
      changedFiles: [GENERATOR_PATH],
      summary: "Deterministic fixture worker applied the bounded atomic fix; no Kimi worker was invoked",
    });
  }
}

class ReadOnlyFixtureReviewer implements WorkerAdapter {
  readonly identity = "fixture-reviewer-independent-read-only";

  async run(assignment: WorkerAssignment): Promise<WorkerResult> {
    const source = await readFile(join(requireWorktree(assignment), GENERATOR_PATH), "utf8");
    if (
      !source.includes("sequence.getAndIncrement()")
      || source.includes("sequence.set(")
      || source.includes("raceWindow")
      || source.includes("awaitRaceWindow")
    ) {
      throw new CrewError("Fixture reviewer rejected the atomic allocation candidate", "FIXTURE_REVIEW_REJECTED", "verification");
    }
    return workerResult(assignment, {
      claims: [],
      observations: ["Read-only inspection found one atomic allocation and no remaining race-window code"],
      changedFiles: [],
      summary: "Independent fixture reviewer approved the bounded change without editing files",
    });
  }
}

export async function runReferenceDemo(options: ReferenceDemoOptions = {}): Promise<ReferenceDemoResult> {
  const demoDirectory = await prepareDemoDirectory(options.demoDirectory);
  const repositoryPath = join(demoDirectory, "repository");
  const databasePath = join(demoDirectory, "data", "crew.sqlite");
  const evidenceDirectory = join(demoDirectory, "evidence");
  const worktreeParent = join(demoDirectory, "worktrees");
  await mkdir(join(demoDirectory, "data"), { recursive: true });
  await mkdir(evidenceDirectory, { recursive: true });
  await cp(locateFixture(options.fixtureDirectory), repositoryPath, {
    recursive: true,
    filter: (source) => !/(?:^|[\\/])(?:target|\.git|\.idea)(?:[\\/]|$)/.test(source),
  });

  const runner = new ProcessRunner();
  await initializeRepository(repositoryPath, runner);
  const specification = validateSpecification(referenceSpecification());
  const checks = acceptanceChecks(options.mavenExecutable ?? "mvn");
  const coordinator = new Coordinator(databasePath);
  const worktrees = new GitWorktreeManager(repositoryPath, { runner });
  let task = coordinator.createTask({
    intakeKey: `reference-demo-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    origin: { interface: "cli", actor: "reference-demo" },
    repository: {
      id: "reference-url-shortener",
      root: repositoryPath,
      defaultBranch: "main",
      writablePaths: [GENERATOR_PATH],
    },
    objective: "Reproduce and atomically fix concurrent duplicate short-code allocation",
  });
  let orchestration: OrchestrationResult | undefined;

  try {
    task = transition(coordinator, task, "SPECIFYING", "Specify the reproduced allocation defect");
    task = coordinator.submitSpecification({
      taskId: task.id,
      specification,
      expectedVersion: task.version,
      actor: "reference-specifier",
      reason: "Submit concurrent and normal HTTP acceptance criteria",
    });
    const approval = coordinator.requestApproval({
      taskId: task.id,
      kind: "SPECIFICATION",
      actionDigest: stableHash(specification),
      actor: "reference-specifier",
      expectedVersion: task.version,
      reason: "Request explicit specification approval",
    });
    task = coordinator.getTask(task.id)!;
    coordinator.decideApproval({
      approvalId: approval.id,
      decision: "APPROVED",
      actor: "reference-human-approver",
      expectedVersion: task.version,
      reason: "Explicitly approve the exact specification hash",
    });
    task = coordinator.getTask(task.id)!;
    if (!task.approvedSpecificationHash) throw new ValidationError("Approved specification hash is missing");
    assertSpecificationUnchanged(specification, task.approvedSpecificationHash);
    task = transition(coordinator, task, "BASELINING", "Observe the failing Maven baseline");

    const worker = new DeterministicFixtureWorker(() => {
      task = transition(coordinator, task, "RUNNING", "Baseline reproduced; start the deterministic fixture worker");
    });
    const reviewer = new ReadOnlyFixtureReviewer();
    const orchestrator = new Orchestrator({
      worker,
      reviewer,
      processRunner: runner,
      worktreeManager: worktrees,
      onWorkerActivity: (assignment, update) => coordinator.observeWorkerActivity(assignment, update),
    });
    orchestration = await orchestrator.run({
      task,
      kind: "bug",
      attempt: 1,
      acceptanceChecks: checks,
      workerTimeoutMs: 30_000,
      verificationTimeoutMs: options.mavenTimeoutMs ?? 240_000,
      worktreeParentDirectory: worktreeParent,
    });
    assertObservedOutcomes(orchestration);
    validateEvidence(orchestration.endgameEvidence, specification);

    const patchPath = join(evidenceDirectory, "candidate.patch");
    const patch = await git(runner, orchestration.worktree.path, ["diff", "--no-ext-diff", orchestration.baseSha, "--"]);
    await writeFile(patchPath, patch.stdout);
    const workerResultPath = join(evidenceDirectory, "worker-result.json");
    const verificationResultPath = join(evidenceDirectory, "verification-result.json");
    const reviewResultPath = join(evidenceDirectory, "review-result.json");
    const evidencePath = join(evidenceDirectory, "evidence.json");
    const endgamePath = join(evidenceDirectory, "endgame.json");
    const verificationResult = independentVerificationResult(orchestration);
    await writeJson(join(evidenceDirectory, "specification.json"), specification);
    await writeJson(workerResultPath, orchestration.workerResult);
    await writeJson(verificationResultPath, verificationResult);
    await writeJson(reviewResultPath, orchestration.reviewResult);
    await writeJson(evidencePath, orchestration.evidence);
    await writeJson(endgamePath, orchestration.endgameEvidence);

    task = coordinator.getTask(task.id)!;
    task = coordinator.recordVerifiedCandidate(orchestration, "reference-orchestrator");
    task = transition(
      coordinator,
      task,
      "AWAITING_HUMAN",
      "Candidate verified; human approval is required for commit and PR",
      endgamePath,
    );

    const report: CompletionReport = {
      built: [`Bounded AtomicLong allocation fix in ${GENERATOR_PATH}`],
      verified: [
        "Broken main reproduced a concurrent duplicate-code HTTP failure",
        "Candidate passed concurrent uniqueness and normal allocation/redirect HTTP tests",
        "Independent read-only review and Endgame evidence validation passed",
      ],
      blocked: ["Candidate commit, push, and PR creation await human action; no candidate delivery was performed"],
      limitations: ["Implementation used a deterministic fixture worker, not a Kimi model"],
      evidence: [evidencePath, endgamePath, patchPath],
    };
    await writeJson(join(evidenceDirectory, "task.json"), task);
    await writeJson(join(evidenceDirectory, "summary.json"), report);
    coordinator.close();

    const reopened = new Coordinator(databasePath);
    try {
      const recovered = reopened.getTask(task.id);
      if (!recovered) throw new CrewError("Durable task disappeared after restart", "RESTART_RECOVERY_FAILED", "verification");
      task = recovered;
      assertDurableHashes(reopened, task, specification);
    } finally {
      reopened.close();
    }

    const result: ReferenceDemoResult = {
      taskId: task.id,
      state: "AWAITING_HUMAN",
      version: task.version,
      task,
      demoDirectory,
      repositoryPath,
      databasePath,
      worktreePath: orchestration.worktree.path,
      evidenceDirectory,
      patchPath,
      changedFiles: orchestration.changedFiles,
      baseline: orchestration.baseline,
      verification: orchestration.verification,
      endgameEvidence: orchestration.endgameEvidence,
      report,
    };
    options.logger?.(formatReferenceDemoResult(result));
    return result;
  } catch (error) {
    await writeJson(join(evidenceDirectory, "failure.json"), {
      message: error instanceof Error ? error.message : String(error),
      taskId: task.id,
      state: task.state,
      version: task.version,
    });
    throw error;
  } finally {
    coordinator.close();
    if (options.removeWorktree && orchestration) {
      await worktrees.remove(orchestration.worktree);
    }
  }
}

export function formatReferenceDemoResult(result: ReferenceDemoResult): string {
  return [
    `Task: ${result.taskId} ${result.state} version=${result.version}`,
    `Built: ${result.report.built.join("; ")}`,
    `Verified: ${result.report.verified.join("; ")}`,
    `Blocked: ${result.report.blocked.join("; ")}`,
    `Evidence: ${result.report.evidence.join(", ")}`,
    `Repository: ${result.repositoryPath}`,
    `Worktree: ${result.worktreePath}`,
    `SQLite: ${result.databasePath}`,
  ].join("\n");
}

function referenceSpecification(): Specification {
  return {
    schema_version: "1.0",
    id: "spec-reference-url-shortener-race",
    title: "Atomic short-code allocation",
    problem: "Concurrent HTTP requests can observe the same sequence value and allocate a duplicate short code",
    outcome: "Concurrent allocations are unique and normal shortening and redirection continue to work",
    acceptance_criteria: [
      {
        id: "AC-1",
        statement: "Two concurrent HTTP shortening requests receive distinct short codes",
        verification: ["mvn -Dtest=ShortCodeConcurrencyIntegrationTest test"],
      },
      {
        id: "AC-2",
        statement: "Sequential HTTP requests receive distinct URL-safe codes and resolve with a redirect",
        verification: ["mvn -Dtest=UrlShortenerIntegrationTest test"],
      },
    ],
    non_goals: ["Persistent URL storage", "Committing or publishing the candidate"],
    constraints: ["Change only ShortCodeGenerator.java", "Keep allocation bounded and lock-free"],
  };
}

function acceptanceChecks(maven: string): AcceptanceCheck[] {
  return [
    { criterionId: "AC-1", argv: [maven, "-q", "-Dtest=ShortCodeConcurrencyIntegrationTest", "test"] },
    { criterionId: "AC-2", argv: [maven, "-q", "-Dtest=UrlShortenerIntegrationTest", "test"] },
  ];
}

function assertObservedOutcomes(result: OrchestrationResult): void {
  const [concurrentBaseline, normalBaseline] = result.baseline;
  if (!concurrentBaseline || commandPassed(concurrentBaseline)) {
    throw new CrewError("The concurrent defect did not fail on broken main", "BASELINE_NOT_REPRODUCED", "verification");
  }
  if (!normalBaseline || !commandPassed(normalBaseline)) {
    throw new CrewError("Normal allocation did not pass on broken main", "NORMAL_BASELINE_FAILED", "verification");
  }
  if (result.verification.length !== 2 || result.verification.some((command) => !commandPassed(command))) {
    throw new CrewError("Both Maven acceptance suites must pass on the candidate", "VERIFICATION_INCOMPLETE", "verification");
  }
  if (result.changedFiles.length !== 1 || result.changedFiles[0] !== GENERATOR_PATH) {
    throw new CrewError("Fixture worker changed files outside its bounded scope", "UNEXPECTED_CANDIDATE_SCOPE", "policy");
  }
}

function independentVerificationResult(result: OrchestrationResult): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: `reference-verification-${result.taskId}`,
    taskId: result.taskId,
    attempt: result.attempt,
    outcome: "COMPLETED",
    claims: [],
    observations: result.verification.map((command) => `${command.argv.join(" ")} exited ${command.exitCode}`),
    changedFiles: [],
    verification: result.verification,
    blockers: [],
    limitations: [],
    summary: "Independent Maven verification passed both HTTP integration suites",
  };
}

function workerResult(
  assignment: WorkerAssignment,
  values: Pick<WorkerResult, "claims" | "observations" | "changedFiles" | "summary">,
): WorkerResult {
  return {
    schemaVersion: CONTRACT_VERSION,
    assignmentId: assignment.id,
    taskId: assignment.taskId,
    attempt: assignment.attempt,
    outcome: "COMPLETED",
    ...values,
    verification: [],
    blockers: [],
    limitations: [],
  };
}

function requireWorktree(assignment: WorkerAssignment): string {
  if (!assignment.worktreePath) {
    throw new CrewError("Fixture adapters require an isolated worktree", "FIXTURE_WORKTREE_REQUIRED", "policy");
  }
  return assignment.worktreePath;
}

function replaceOnce(source: string, search: string, replacement: string): string {
  const first = source.indexOf(search);
  if (first < 0 || first !== source.lastIndexOf(search)) {
    throw new CrewError("Fixture source no longer matches the bounded demonstration patch", "FIXTURE_PATCH_MISMATCH", "worker_crash");
  }
  return `${source.slice(0, first)}${replacement}${source.slice(first + search.length)}`;
}

function transition(
  coordinator: Coordinator,
  task: Task,
  toState: Task["state"],
  reason: string,
  evidenceReference?: string,
): Task {
  return coordinator.transition({
    taskId: task.id,
    toState,
    expectedVersion: task.version,
    actor: "reference-coordinator",
    reason,
    ...(evidenceReference ? { evidenceReference } : {}),
  });
}

function commandPassed(command: CommandResult): boolean {
  return !command.timedOut && command.exitCode === 0;
}

async function prepareDemoDirectory(requested: string | undefined): Promise<string> {
  if (!requested) return mkdtemp(join(tmpdir(), "kimi-crew-reference-demo-"));
  const directory = resolve(requested);
  await mkdir(directory, { recursive: true });
  if ((await readdir(directory)).length > 0) {
    throw new ValidationError("Reference demo directory must be empty");
  }
  return directory;
}

function locateFixture(requested: string | undefined): string {
  if (requested) return resolve(requested);
  const candidates = [
    resolve(MODULE_DIRECTORY, "../fixtures/url-shortener"),
    resolve(MODULE_DIRECTORY, "../../fixtures/url-shortener"),
  ];
  const fixture = candidates.find((candidate) => existsSync(join(candidate, "pom.xml")));
  if (!fixture) throw new ValidationError("Unable to locate fixtures/url-shortener");
  return fixture;
}

async function initializeRepository(repository: string, runner: CommandExecutor): Promise<void> {
  await git(runner, repository, ["init", "-b", "main"]);
  await git(runner, repository, ["config", "user.email", "reference-demo@example.invalid"]);
  await git(runner, repository, ["config", "user.name", "Reference Demo Fixture"]);
  await git(runner, repository, ["add", "."]);
  await git(runner, repository, ["commit", "-m", "test: preserve broken fixture main"]);
}

async function git(runner: CommandExecutor, cwd: string, args: readonly string[]): Promise<CommandResult> {
  const result = await runner.run(["git", ...args], { cwd, timeoutMs: 30_000 });
  if (!commandPassed(result)) {
    throw new CrewError(`git ${args.join(" ")} failed: ${result.stderr || result.stdout}`, "GIT_COMMAND_FAILED", "tool");
  }
  return result;
}

function assertDurableHashes(coordinator: Coordinator, task: Task, specification: Specification): void {
  if (!task.approvedSpecificationHash) throw new ValidationError("Recovered task has no approved specification hash");
  assertSpecificationUnchanged(specification, task.approvedSpecificationHash);
  const approvals = coordinator.store.listApprovals(task.id);
  if (
    approvals.length !== 1
    || approvals[0]!.status !== "APPROVED"
    || approvals[0]!.actionDigest !== stableHash(specification)
    || !task.approvalIds.includes(approvals[0]!.id)
  ) {
    throw new ValidationError("Recovered specification approval hashes are inconsistent");
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : undefined;
if (invokedPath === fileURLToPath(import.meta.url)) {
  runReferenceDemo({ logger: (message) => console.log(message) }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exitCode = 1;
  });
}
