import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { GitWorktreeManager } from "../src/git-worktree.js";
import { stableHash } from "../src/ids.js";

const execute = promisify(execFile);

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execute("git", args, { cwd });
  return stdout.trim();
}

async function repository(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kimi-crew-git-"));
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(`${root}-crew-worktrees`, { recursive: true, force: true });
  });
  await git(root, "init", "-b", "main");
  await git(root, "config", "user.email", "crew-test@example.invalid");
  await git(root, "config", "user.name", "Crew Test");
  await writeFile(join(root, "tracked.txt"), "base\n");
  await git(root, "add", "tracked.txt");
  await git(root, "commit", "-m", "test: base");
  return root;
}

test("creates an isolated feature worktree without changing the default branch", async (t) => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root, { defaultBranch: "main" });
  const base = await manager.resolveBase();
  const handle = await manager.create({ taskId: "task/isolation", attempt: 1 });

  assert.equal(handle.baseSha, base.sha);
  assert.equal(handle.headSha, base.sha);
  assert.match(handle.branch, /^crew\/task-isolation-attempt-1-/);
  assert.equal(await readFile(join(handle.path, "tracked.txt"), "utf8"), "base\n");

  await writeFile(join(handle.path, "feature.txt"), "worker\n");
  await writeFile(join(root, "main-only.txt"), "main\n");
  const inspection = await manager.inspect(handle.path, base.sha);

  assert.deepEqual(inspection.changedFiles, ["feature.txt"]);
  assert.deepEqual(inspection.status, ["?? feature.txt"]);
  assert.equal(inspection.dirty, true);
  assert.equal(inspection.branch, handle.branch);
  assert.equal(inspection.headSha, base.sha);
  assert.equal(await git(root, "rev-parse", "main"), base.sha);
  await assert.rejects(readFile(join(root, "feature.txt"), "utf8"));
  await assert.rejects(readFile(join(handle.path, "main-only.txt"), "utf8"));
});

test("inspection fingerprint detects content changes even when porcelain status is unchanged", async (t) => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const base = await manager.resolveBase("main");
  const handle = await manager.create({ taskId: "fingerprint", attempt: 2 });
  await writeFile(join(handle.path, "tracked.txt"), "first worker change\n");
  const before = await manager.inspect(handle.path, base.sha);
  await writeFile(join(handle.path, "tracked.txt"), "reviewer changed the same file\n");
  const after = await manager.inspect(handle.path, base.sha);

  assert.deepEqual(before.status, after.status);
  assert.deepEqual(before.changedFiles, after.changedFiles);
  assert.notEqual(before.fingerprint, after.fingerprint);
  assert.equal(await git(root, "rev-parse", "HEAD"), base.sha);
});


test("patchHash hashes the exact raw git diff output", async (t) => {
  const root = await repository(t);
  const manager = new GitWorktreeManager(root);
  const base = await manager.resolveBase("main");
  const handle = await manager.create({ taskId: "patch-hash", attempt: 1 });
  await writeFile(join(handle.path, "tracked.txt"), "first\nsecond\n");
  const exact = await execute("git", ["diff", "--no-ext-diff", base.sha, "--"], { cwd: handle.path });

  assert.equal(await manager.patchHash(handle.path, base.sha), stableHash(exact.stdout));
  await writeFile(join(handle.path, "tracked.txt"), "changed patch\n");
  assert.notEqual(await manager.patchHash(handle.path, base.sha), stableHash(exact.stdout));
});
