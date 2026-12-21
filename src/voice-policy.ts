import { ValidationError } from "./errors.js";
import type { VoiceClassification } from "./voice-contracts.js";

export const MAX_VOICE_TRANSCRIPT_LENGTH = 4_000;
export const MAX_TRANSCRIPT_LENGTH = MAX_VOICE_TRANSCRIPT_LENGTH;

const CANCELLATION_WORD = "(?:cancel|cancelling|canceling|stop|stopping|abort|aborting|terminate|terminating|halt|halting|kill|killing)";
const NON_WORK_CANCELLATION_TARGET = /^\s+(?:the\s+)?(?:idea|plan|proposal|concept|thought|suggestion|design|spec|specification)\b/i;
const NEGATED_CANCELLATION = /(?:\bnever|\bnot|\bdon't|\bdont|\bcan't|\bcannot|\bavoid)\s+(?:\w+\s+){0,3}$/i;

export function normalizeVoiceTranscript(
  transcript: string,
  maximumLength = MAX_VOICE_TRANSCRIPT_LENGTH,
): string {
  if (typeof transcript !== "string" || !transcript.trim()) {
    throw new ValidationError("Voice transcript must be a non-empty string");
  }
  const normalized = transcript.trim();
  if (normalized.length > maximumLength) {
    throw new ValidationError(`Voice transcript exceeds the ${maximumLength} character limit`);
  }
  return normalized;
}

export function classifyVoiceTranscript(
  transcript: string,
  activeTaskId?: string,
  maximumLength = MAX_VOICE_TRANSCRIPT_LENGTH,
): VoiceClassification {
  const instruction = normalizeVoiceTranscript(transcript, maximumLength);
  const text = instruction.toLowerCase().replace(/[’‘]/g, "'");
  const hasActiveTask = activeTaskId !== undefined && activeTaskId.trim().length > 0;
  const cancellation = findWorkCancellation(text);

  if (cancellation === "explicit" && hasActiveTask) {
    return {
      intent: "cancel",
      instruction,
      reason: "Explicit cancellation or stopping of the active work was requested.",
    };
  }

  if (isQueueRequest(text) && hasActiveTask) {
    return {
      intent: "queue",
      instruction,
      reason: "The instruction was explicitly placed after the current turn or task.",
    };
  }

  if (isStatusRequest(text) && hasActiveTask) {
    return {
      intent: "status",
      instruction,
      reason: "The transcript asks for the current task status or progress.",
    };
  }

  if (hasActiveTask) {
    const reason = cancellation === "negated"
      ? "Cancellation language was negated, so the active task will receive a steering instruction."
      : cancellation === "non-work"
        ? "The transcript cancels an idea or proposal rather than the active work."
        : cancellation === "explicit"
          ? "Cancellation requires an active task; the supplied active task remains the default steering target."
          : "An active task was supplied, so the final transcript is a steering instruction by default.";
    return { intent: "steer", instruction, reason };
  }

  const reason = cancellation === "negated"
    ? "Cancellation language was negated and no active task was supplied, so the transcript starts a new task."
    : "No active task was supplied, so the final transcript starts a new task by default.";
  return { intent: "task", instruction, reason };
}

export const classifyVoiceIntent = classifyVoiceTranscript;

export class VoicePolicy {
  classify(transcript: string, activeTaskId?: string): VoiceClassification {
    return classifyVoiceTranscript(transcript, activeTaskId);
  }
}

export function requiresTypedApproval(transcript: string): boolean {
  const text = transcript.toLowerCase().replace(/[’‘]/g, "'");
  if (/\b(?:merge|deploy|delete|destroy|approve|reject)\b/i.test(text)) {
    return true;
  }
  return /\b(?:change|update|modify|edit|disable|bypass|remove|rotate|reveal|show|read|print|export|exfiltrate|set)\b[\s\S]*\b(?:credentials?|secrets?|tokens?|keys?|polic(?:y|ies))\b/i.test(text)
    || /\b(?:credentials?|secrets?|tokens?|keys?|polic(?:y|ies))\b[\s\S]*\b(?:delete|destroy|remove|rotate|reveal|show|read|print|export|exfiltrate|change|update|modify|edit|disable|bypass|set)\b/i.test(text);
}

function findWorkCancellation(text: string): "explicit" | "negated" | "non-work" | undefined {
  const expression = new RegExp(`\\b${CANCELLATION_WORD}\\b`, "gi");
  let sawNegated = false;
  let sawNonWork = false;
  for (let match = expression.exec(text); match; match = expression.exec(text)) {
    const index = match.index;
    const prefix = text.slice(Math.max(0, index - 64), index);
    const suffix = text.slice(index + match[0].length);
    if (NEGATED_CANCELLATION.test(prefix)) {
      sawNegated = true;
      continue;
    }
    if (NON_WORK_CANCELLATION_TARGET.test(suffix)) {
      sawNonWork = true;
      continue;
    }
    return "explicit";
  }
  return sawNegated ? "negated" : sawNonWork ? "non-work" : undefined;
}

function isQueueRequest(text: string): boolean {
  return /\bqueue\b/i.test(text)
    || /\bafter\s+(?:this|the\s+current|current|the\s+active)\b[\s\S]*\b(?:turn|task|work|run)\b/i.test(text)
    || /\bwhen\s+(?:it|this|the\s+current\s+task)\s+(?:is\s+)?(?:done|finished|complete)\b/i.test(text)
    || /\bnext\s+turn\b/i.test(text)
    || /\bfollow[- ]?up\b/i.test(text);
}

function isStatusRequest(text: string): boolean {
  return /\b(?:status|progress)\b/i.test(text)
    || /\b(?:update\s+me|where\s+are\s+we|how\s+is\s+(?:it|the\s+task|the\s+work)\s+going)\b/i.test(text)
    || /\b(?:is|are)\b[\s\S]*\b(?:done|finished|complete)\b/i.test(text);
}
