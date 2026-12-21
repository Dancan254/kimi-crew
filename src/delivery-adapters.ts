import type { Task } from "./contracts.js";
import type {
  CreatePullRequestRequest,
  FindPullRequestRequest,
  GitHubGateway,
  GitPushRequest,
  GitTransport,
} from "./delivery.js";
import { CrewError, ValidationError } from "./errors.js";
import { ProcessRunner, type CommandExecutor } from "./process.js";

export class GhCliGitHubGateway implements GitHubGateway {
  private readonly runner: CommandExecutor;

  constructor(options: { runner?: CommandExecutor; cwd?: string } = {}) {
    this.runner = options.runner ?? new ProcessRunner();
    this.cwd = options.cwd;
  }

  private readonly cwd: string | undefined;

  async findPullRequest(request: FindPullRequestRequest) {
    validateGitHubRepository(request.repository);
    const output = await this.gh([
      "pr", "list",
      "--repo", request.repository,
      "--state", "open",
      "--head", request.headBranch,
      "--base", request.baseBranch,
      "--limit", "1",
      "--json", "number,url,headRefOid,baseRefName,headRefName",
    ]);
    let values: unknown;
    try {
      values = JSON.parse(output);
    } catch {
      throw new CrewError("GitHub CLI returned malformed pull request JSON", "GITHUB_MALFORMED_RESPONSE", "transport");
    }
    if (!Array.isArray(values) || values.length === 0) return null;
    return parsePullRequest(values[0]);
  }

  async createPullRequest(request: CreatePullRequestRequest) {
    validateGitHubRepository(request.repository);
    await this.gh([
      "pr", "create",
      "--repo", request.repository,
      "--base", request.baseBranch,
      "--head", request.headBranch,
      "--title", request.title,
      "--body", request.body,
    ]);
    const created = await this.findPullRequest(request);
    if (!created) throw new CrewError("GitHub CLI created a PR that could not be reloaded", "GITHUB_RECONCILIATION_FAILED", "transport");
    return created;
  }

  private async gh(args: readonly string[]): Promise<string> {
    const result = await this.runner.run(["gh", ...args], {
      cwd: this.cwd ?? process.cwd(),
      timeoutMs: 60_000,
      maxOutputBytes: 1024 * 1024,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new CrewError(
        `GitHub CLI failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
        result.timedOut ? "GITHUB_TIMEOUT" : "GITHUB_COMMAND_FAILED",
        result.timedOut ? "timeout" : "transport",
      );
    }
    return result.stdout;
  }
}

export class GitCliTransport implements GitTransport {
  private readonly runner: CommandExecutor;

  constructor(readonly repositoryRoot: string, options: { runner?: CommandExecutor } = {}) {
    this.runner = options.runner ?? new ProcessRunner();
  }

  async push(request: GitPushRequest): Promise<void> {
    validateGitHubRepository(request.repository);
    const current = await this.git(["rev-parse", "--verify", `${request.branch}^{commit}`]);
    if (current !== request.sha) {
      throw new CrewError("Approved commit SHA does not match the branch being pushed", "STALE_DELIVERY_BRANCH", "conflict");
    }
    await this.git(["push", "--no-verify", "origin", `${request.branch}:${request.branch}`]);
  }

  private async git(args: readonly string[]): Promise<string> {
    const result = await this.runner.run(["git", ...args], {
      cwd: this.repositoryRoot,
      timeoutMs: 120_000,
      maxOutputBytes: 1024 * 1024,
    });
    if (result.exitCode !== 0 || result.timedOut) {
      throw new CrewError(
        `Git delivery command failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`,
        result.timedOut ? "GIT_DELIVERY_TIMEOUT" : "GIT_DELIVERY_FAILED",
        result.timedOut ? "timeout" : "tool",
      );
    }
    return result.stdout.trim();
  }
}

export async function resolveGitHubRepository(
  task: Task,
  options: { runner?: CommandExecutor; override?: string } = {},
): Promise<string> {
  if (options.override) return validateGitHubRepository(options.override);
  const runner = options.runner ?? new ProcessRunner();
  const result = await runner.run(["git", "remote", "get-url", "origin"], {
    cwd: task.repository.root,
    timeoutMs: 30_000,
  });
  if (result.exitCode !== 0 || result.timedOut) {
    throw new CrewError("Configure a GitHub origin remote or KIMI_CREW_GITHUB_REPOSITORY before execution", "GITHUB_REPOSITORY_MISSING", "policy");
  }
  return parseGitHubRepository(result.stdout.trim());
}

export function parseGitHubRepository(remote: string): string {
  const trimmed = remote.trim().replace(/\.git$/u, "").replace(/\/$/u, "");
  const patterns = [
    /^git@github\.com:([^/]+\/[^/]+)$/iu,
    /^https:\/\/github\.com\/([^/]+\/[^/]+)$/iu,
    /^ssh:\/\/git@github\.com\/([^/]+\/[^/]+)$/iu,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(trimmed);
    if (match?.[1]) return validateGitHubRepository(match[1]);
  }
  throw new ValidationError(`Git origin is not a supported GitHub repository URL: ${remote}`);
}

function validateGitHubRepository(value: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value)) throw new ValidationError("GitHub repository must use owner/name format");
  return value;
}

function parsePullRequest(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CrewError("GitHub returned an invalid PR", "GITHUB_MALFORMED_RESPONSE", "transport");
  const record = value as Record<string, unknown>;
  if (
    !Number.isSafeInteger(record.number) || (record.number as number) < 1
    || typeof record.url !== "string" || !record.url
    || typeof record.headRefOid !== "string" || !record.headRefOid
    || typeof record.baseRefName !== "string" || !record.baseRefName
    || typeof record.headRefName !== "string" || !record.headRefName
  ) {
    throw new CrewError("GitHub PR response is missing required fields", "GITHUB_MALFORMED_RESPONSE", "transport");
  }
  return {
    number: record.number as number,
    url: record.url,
    headSha: record.headRefOid,
    baseBranch: record.baseRefName,
    headBranch: record.headRefName,
  };
}
