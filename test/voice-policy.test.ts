import assert from "node:assert/strict";
import test from "node:test";
import { ValidationError } from "../src/errors.js";
import {
  MAX_VOICE_TRANSCRIPT_LENGTH,
  VoicePolicy,
  classifyVoiceTranscript,
  requiresTypedApproval,
} from "../src/voice-policy.js";

test("voice policy defaults to steering with an active task and task creation without one", () => {
  const steering = classifyVoiceTranscript("  Focus on the failing integration test.  ", "task-1");
  assert.equal(steering.intent, "steer");
  assert.equal(steering.instruction, "Focus on the failing integration test.");
  assert.match(steering.reason, /active task/i);

  const created = new VoicePolicy().classify("Build a small URL shortener");
  assert.equal(created.intent, "task");
  assert.match(created.reason, /no active task/i);
});

test("voice policy distinguishes explicit cancellation, queueing, status, and ordinary steering", () => {
  for (const transcript of [
    "Cancel the active task",
    "Please stop this work",
    "Abort the current run",
    "Terminate the task",
    "Cancelling the task",
    "Canceling the current work",
    "Stopping the work",
    "Aborting this run",
    "Terminating the task",
    "Halting the active work",
    "Killing the job",
  ]) {
    assert.equal(classifyVoiceTranscript(transcript, "task-1").intent, "cancel", transcript);
  }
  for (const transcript of [
    "Queue the broader browser tests",
    "After this turn, run the complete suite",
    "Run the migration check next turn",
    "When it is finished, add a follow-up test",
  ]) {
    assert.equal(classifyVoiceTranscript(transcript, "task-1").intent, "queue", transcript);
  }
  for (const transcript of [
    "What is the status?",
    "Give me the current progress",
    "Is it done?",
    "Where are we?",
  ]) {
    assert.equal(classifyVoiceTranscript(transcript, "task-1").intent, "status", transcript);
  }
  assert.equal(classifyVoiceTranscript("Narrow the fix to allocation", "task-1").intent, "steer");
  assert.equal(classifyVoiceTranscript("Cancel the active task").intent, "task");
  assert.equal(classifyVoiceTranscript("What is the status?").intent, "task");
});

test("negated and non-work cancellation phrases never cancel active work", () => {
  for (const transcript of [
    "Do not cancel the task; focus on verification",
    "Don't cancel this run",
    "Never cancel the active work",
    "Please do not ever stop the task",
    "Avoid cancelling this",
    "Do not stop the work",
    "Never terminate the active task",
    "Cancelling the idea, but keeping the implementation",
    "Cancel the idea, but keep the implementation",
    "Stop the proposal, not the task",
  ]) {
    const result = classifyVoiceTranscript(transcript, "task-1");
    assert.equal(result.intent, "steer", transcript);
    assert.ok(result.reason.length > 0);
  }
  assert.equal(classifyVoiceTranscript("Do not cancel the task, but stop the current work", "task-1").intent, "cancel");
});

test("voice policy rejects empty and excessive transcripts and explains classifications", () => {
  for (const transcript of ["", "   ", "\n\t"]) {
    assert.throws(() => classifyVoiceTranscript(transcript), ValidationError);
  }
  assert.throws(
    () => classifyVoiceTranscript("x".repeat(MAX_VOICE_TRANSCRIPT_LENGTH + 1)),
    /character limit/,
  );
  assert.equal(classifyVoiceTranscript("x".repeat(MAX_VOICE_TRANSCRIPT_LENGTH)).intent, "task");
  assert.match(classifyVoiceTranscript("queue tests", "task-1").reason, /after|current/i);
});

test("sensitive operations require visible typed approval", () => {
  for (const transcript of [
    "Merge the pull request",
    "Deploy this to production",
    "Delete the stored credentials",
    "Disable the approval policy",
    "Approve the deployment",
  ]) {
    assert.equal(requiresTypedApproval(transcript), true, transcript);
  }
  assert.equal(requiresTypedApproval(transcriptSafe()), false);
});

function transcriptSafe(): string {
  return "Focus on verification and do not cancel the active task";
}
