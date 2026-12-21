import { createHash } from "node:crypto";
import { mkdir, lstat, readFile, readlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { CrewError } from "./errors.js";
import { newId, stableHash } from "./ids.js";
import { ProcessRunner, type CommandExecutor } from "./process.js";

export interface GitBase {
  repositoryRoot: string;
  ref: string;
  sha: string;
}

export interface WorktreeHandle {
  path: string;
  branch: string;
  baseSha: string;
  headSha: string;
}

export interface CreateWorktreeInput {
  taskId: string;
  attempt: number;
  baseRef?: string;
  baseSha?: string;
  parentDirectory?: string;
}

export interface WorktreeInspection {
  path: string;
  branch: string;
  headSha: string;
  changedFiles: string[];
  status: string[];
  dirty: boolean;
  fingerprint: string;
}

export interface GitWorktreeOptions {
  runner?: CommandExecutor;
  defaultBranch?: string;
}

const GIT_OUTPUT_LIMIT = 16 * 1024 * 1024;

export class GitWorktreeManager {
  private readonly runner: CommandExecutor;
  private readonly defaultBranch?: string;

  constructor(
    readonly repositoryRoot: string,
    options: GitWorktreeOptions | CommandExecutor = {},
  ) {
    if ("run" in options) {
      this.runner = options;
    } else {
      this.runner = options.runner ?? new ProcessRunner();
      if (options.defaultBranch !== undefined) this.defaultBranch = options.defaultBranch;
    }
  }

  async resolveBase(ref?: string): Promise<GitBase> {
    const selectedRef = ref ?? this.defaultBranch ?? "HEAD";
    const rootResult = await this.git(this.repositoryRoot, ["rev-parse", "--show-toplevel"]);
    const shaResult = await this.git(this.repositoryRoot, ["rev-parse", "--verify", `${selectedRef}^{commit}`]);
    return {
      repositoryRoot: rootResult.stdout.trim(),
      ref: selectedRef,
      sha: requireSha(shaResult.stdout.trim(), selectedRef),
    };
  }

  async create(input: CreateWorktreeInput): Promise<WorktreeHandle> {
    if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) {
      throw new CrewError("Worktree attempt must be a positive integer", "INVALID_ATTEMPT");
    }
    const base = input.baseSha
      ? { sha: requireSha(input.baseSha, "baseSha") }
      : { sha: (await this.resolveBase(input.baseRef)).sha };
    const id = newId("wt").slice(-12);
    const safeTaskId = sanitizeBranchComponent(input.taskId);
    const branch = `crew/${safeTaskId}-attempt-${input.attempt}-${id}`;
    const parent = input.parentDirectory ?? join(dirname(this.repositoryRoot), `${basename(this.repositoryRoot)}-crew-worktrees`);
    const path = join(parent, `${safeTaskId}-${input.attempt}-${id}`);
    await mkdir(parent, { recursive: true });
    await this.git(this.repositoryRoot, ["worktree", "add", "-b", branch, path, base.sha]);
    return { path, branch, baseSha: base.sha, headSha: base.sha };
  }

  async inspect(path: string, baseSha: string): Promise<WorktreeInspection> {
    requireSha(baseSha, "baseSha");
    const [head, branch, status, changed, untracked] = await Promise.all([
      this.git(path, ["rev-parse", "HEAD"]),
      this.git(path, ["branch", "--show-current"]),
      this.git(path, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]),
      this.git(path, ["diff", "--name-only", "-z", "--no-ext-diff", baseSha, "--"]),
      this.git(path, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const changedFiles = [...new Set([...nulSeparated(changed.stdout), ...nulSeparated(untracked.stdout)])].sort();
    const fileStates = await Promise.all(changedFiles.map(async (file) => fingerprintFile(path, file)));
    return {
      path,
      branch: branch.stdout.trim(),
      headSha: requireSha(head.stdout.trim(), "HEAD"),
      changedFiles,
      status: statusEntries(status.stdout),
      dirty: status.stdout.length > 0,
      fingerprint: stableHash({
        baseSha,
        headSha: head.stdout.trim(),
        branch: branch.stdout.trim(),
        status: status.stdout,
        files: fileStates,
      }),
    };
  }

  async patchHash(path: string, baseSha: string): Promise<string> {
    requireSha(baseSha, "baseSha");
    const patch = await this.git(path, ["diff", "--no-ext-diff", baseSha, "--"]);
    return stableHash(patch.stdout);
  }

  async remove(handle: Pick<WorktreeHandle, "path" | "branch">): Promise<void> {
    await this.git(this.repositoryRoot, ["worktree", "remove", "--force", handle.path]);
    await this.git(this.repositoryRoot, ["branch", "-D", "--", handle.branch]);
  }

  private async git(cwd: string, args: readonly string[]) {
    const result = await this.runner.run(["git", ...args], {
      cwd,
      maxOutputBytes: GIT_OUTPUT_LIMIT,
      timeoutMs: 30_000,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      const detail = result.stderr.trim() || result.stdout.trim() || `exit code ${result.exitCode}`;
      throw new CrewError(`git ${args[0] ?? "command"} failed: ${detail}`, "GIT_COMMAND_FAILED", "tool");
    }
    return result;
  }
}

function sanitizeBranchComponent(value: string): string {
  const sanitized = value.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  if (!sanitized) throw new CrewError("Task ID cannot form a git branch name", "INVALID_TASK_ID");
  return sanitized.slice(0, 80);
}

function requireSha(value: string, description: string): string {
  if (!/^[0-9a-f]{40,64}$/i.test(value)) {
    throw new CrewError(`Invalid git SHA for ${description}`, "INVALID_GIT_SHA");
  }
  return value;
}

function nulSeparated(output: string): string[] {
  return output.split("\0").filter((entry) => entry.length > 0);
}

function statusEntries(output: string): string[] {
  const fields = nulSeparated(output);
  const entries: string[] = [];
  for (let index = 0; index < fields.length; index += 1) {
    const entry = fields[index]!;
    const code = entry.slice(0, 2);
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") {
      const destination = fields[index + 1];
      index += 1;
      entries.push(`${entry} <- ${destination ?? "unknown"}`);
    } else {
      entries.push(entry);
    }
  }
  return entries;
}

async function fingerprintFile(root: string, relativePath: string): Promise<Record<string, string>> {
  const path = resolve(root, relativePath);
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink()) {
      return { path: relativePath, mode: "symlink", hash: stableHash(await readlink(path)) };
    }
    if (!stat.isFile()) {
      return { path: relativePath, mode: stat.mode.toString(8), hash: "non-file" };
    }
    const content = await readFile(path);
    return {
      path: relativePath,
      mode: stat.mode.toString(8),
      hash: createHash("sha256").update(content).digest("hex"),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: relativePath, mode: "missing", hash: "missing" };
    }
    throw error;
  }
}
