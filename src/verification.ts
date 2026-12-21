import type { CommandResult } from "./contracts.js";

export function executedZeroTests(command: CommandResult): boolean {
  const output = `${command.stdout}\n${command.stderr}`;
  const mavenCounts = [...output.matchAll(/\bTests run:\s*(\d+)/giu)].map((match) => Number(match[1]));
  if (mavenCounts.length > 0 && mavenCounts.every((count) => Number.isSafeInteger(count))) {
    return mavenCounts.reduce((total, count) => total + count, 0) === 0;
  }
  return /\bRan 0 tests\b/iu.test(output)
    || /\b0 tests (?:passed|successful|completed)\b/iu.test(output)
    || /\bNo tests (?:found|were executed|matching)\b/iu.test(output);
}

export function commandFailed(command: CommandResult): boolean {
  return command.timedOut || command.exitCode !== 0 || executedZeroTests(command);
}
