import { spawn } from "node:child_process";
import { type CommandResult } from "./contracts.js";
import { ValidationError } from "./errors.js";
import { now } from "./ids.js";

export type Redaction = string | RegExp;

export interface ProcessRunOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
  redactions?: readonly Redaction[];
}

export interface CommandExecutor {
  run(argv: readonly string[], options: ProcessRunOptions): Promise<CommandResult>;
}

interface Collector {
  chunks: Buffer[];
  bytes: number;
  limit: number;
  truncated: boolean;
}

const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_KILL_GRACE_MS = 250;
const TRUNCATION_MARKER = "\n...[output truncated]";

export class ProcessRunner implements CommandExecutor {
  constructor(private readonly killGraceMs = DEFAULT_KILL_GRACE_MS) {}

  run(argv: readonly string[], options: ProcessRunOptions): Promise<CommandResult> {
    validateArgv(argv);
    const timeoutMs = options.timeoutMs ?? 0;
    if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new ValidationError("timeoutMs must be a non-negative finite number");
    }
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 1) {
      throw new ValidationError("maxOutputBytes must be a positive integer");
    }

    const startedAt = now();
    const started = Date.now();
    const stdout = newCollector(maxOutputBytes);
    const stderr = newCollector(maxOutputBytes);
    const redactions = [...(options.redactions ?? []), ...secretEnvironmentValues(options.env)];

    return new Promise((resolve) => {
      const child = spawn(argv[0]!, argv.slice(1), {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        shell: false,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
      let timedOut = false;
      let spawnError: Error | undefined;
      let forceKillTimer: NodeJS.Timeout | undefined;
      const timeout = timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            terminate(child.pid, "SIGTERM");
            forceKillTimer = setTimeout(() => terminate(child.pid, "SIGKILL"), this.killGraceMs);
          }, timeoutMs)
        : undefined;

      child.stdout.on("data", (chunk: Buffer) => collect(stdout, chunk));
      child.stderr.on("data", (chunk: Buffer) => collect(stderr, chunk));
      child.once("error", (error) => {
        spawnError = error;
      });
      child.once("close", (code) => {
        if (timeout) clearTimeout(timeout);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        if (timedOut) terminate(child.pid, "SIGKILL");

        if (spawnError) {
          collect(stderr, Buffer.from(spawnError.message));
        }
        const output = (collector: Collector) => finishOutput(collector, redactions, maxOutputBytes);
        resolve({
          argv: [...argv],
          cwd: options.cwd,
          exitCode: timedOut ? 124 : code ?? (spawnError ? 127 : 1),
          stdout: output(stdout),
          stderr: output(stderr),
          startedAt,
          durationMs: Date.now() - started,
          timedOut,
        });
      });
    });
  }
}

function validateArgv(argv: readonly string[]): void {
  if (argv.length === 0 || !argv[0]?.trim()) {
    throw new ValidationError("Command argv must contain an executable");
  }
  if (argv.some((argument) => typeof argument !== "string" || argument.includes("\0"))) {
    throw new ValidationError("Command argv entries must be strings without NUL bytes");
  }
}

function newCollector(limit: number): Collector {
  return { chunks: [], bytes: 0, limit, truncated: false };
}

function collect(collector: Collector, chunk: Buffer): void {
  const remaining = collector.limit - collector.bytes;
  if (remaining > 0) {
    collector.chunks.push(chunk.subarray(0, remaining));
    collector.bytes += Math.min(chunk.length, remaining);
  }
  if (chunk.length > remaining) collector.truncated = true;
}

function finishOutput(collector: Collector, redactions: readonly Redaction[], maxOutputBytes: number): string {
  let text = redact(Buffer.concat(collector.chunks).toString("utf8"), redactions);
  if (collector.truncated) text += TRUNCATION_MARKER;
  return boundUtf8(text, maxOutputBytes);
}

function redact(text: string, redactions: readonly Redaction[]): string {
  let result = text;
  for (const redaction of redactions) {
    if (typeof redaction === "string") {
      if (redaction) result = result.split(redaction).join("[REDACTED]");
      continue;
    }
    if (redaction.source === "(?:)" || redaction.source === "") continue;
    const flags = redaction.flags.includes("g") ? redaction.flags : `${redaction.flags}g`;
    result = result.replace(new RegExp(redaction.source, flags), "[REDACTED]");
  }
  return result;
}

function secretEnvironmentValues(env: NodeJS.ProcessEnv | undefined): string[] {
  if (!env) return [];
  return Object.entries(env)
    .filter(([name, value]) => /(?:KEY|PASSWORD|SECRET|TOKEN)/i.test(name) && typeof value === "string" && value.length >= 4)
    .map(([, value]) => value!);
}

function boundUtf8(text: string, maxOutputBytes: number): string {
  if (Buffer.byteLength(text) <= maxOutputBytes) return text;
  const marker = TRUNCATION_MARKER;
  const markerBytes = Buffer.byteLength(marker);
  if (maxOutputBytes <= markerBytes) {
    return Buffer.from(marker).subarray(0, maxOutputBytes).toString("utf8");
  }
  const prefix = Buffer.from(text).subarray(0, maxOutputBytes - markerBytes).toString("utf8");
  return `${prefix}${marker}`;
}

function terminate(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      process.kill(pid, signal);
    } else {
      process.kill(-pid, signal);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}
