import assert from "node:assert/strict";
import test from "node:test";
import type { CommandResult } from "../src/contracts.js";
import { commandFailed, executedZeroTests } from "../src/verification.js";

function output(stdout: string, exitCode = 0): CommandResult {
  return {
    argv: ["./mvnw", "test"],
    cwd: "/work",
    exitCode,
    stdout,
    stderr: "",
    startedAt: "2026-01-01T00:00:00.000Z",
    durationMs: 1,
    timedOut: false,
  };
}

test("zero executed tests fail even when the process exits zero", () => {
  for (const stdout of [
    "[INFO] Tests run: 0, Failures: 0, Errors: 0, Skipped: 0",
    "Ran 0 tests in 0.001s",
    "0 tests successful",
    "No tests found",
  ]) {
    const command = output(stdout);
    assert.equal(executedZeroTests(command), true, stdout);
    assert.equal(commandFailed(command), true, stdout);
    assert.equal(command.exitCode, 0);
  }
});

test("positive test counts and aggregate multi-module counts remain valid", () => {
  assert.equal(commandFailed(output("Tests run: 2, Failures: 0")), false);
  assert.equal(commandFailed(output("Tests run: 0, Failures: 0\nTests run: 3, Failures: 0")), false);
  assert.equal(commandFailed(output("Tests run: 2, Failures: 0", 1)), true);
  assert.equal(commandFailed(output("Build succeeded with no test summary")), false);
});
