import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { COMMAND_CENTER_WEBSOCKET_JS, COMMAND_CENTER_WORKLET_JS } from "../src/command-center-websocket.js";
import {
  COMMAND_CENTER_CSS,
  COMMAND_CENTER_HTML,
  COMMAND_CENTER_JS,
  startCommandCenter,
  type CommandCenterServer,
} from "../src/command-center.js";

async function withServer(
  run: (server: CommandCenterServer) => Promise<void>,
  options: { livekitClientPath?: string } = {},
): Promise<void> {
  const server = await startCommandCenter(options);
  try {
    await run(server);
  } finally {
    await server.close();
  }
}

function rawRequest(
  server: CommandCenterServer,
  path: string,
  method = "GET",
): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const call = request(server.url, { path, method }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.once("end", () => resolve({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
        headers: response.headers,
      }));
    });
    call.once("error", reject);
    call.end();
  });
}

test("command center serves static HTML, CSS, browser JS, and the installed LiveKit UMD", async () => {
  await withServer(async (server) => {
    const cases = [
      { path: "/", contentType: /^text\/html; charset=utf-8$/, content: COMMAND_CENTER_HTML },
      { path: "/assets/command-center.css", contentType: /^text\/css; charset=utf-8$/, content: COMMAND_CENTER_CSS },
      { path: "/assets/command-center.js", contentType: /^text\/javascript; charset=utf-8$/, content: COMMAND_CENTER_JS },
      { path: "/assets/command-center-websocket.js", contentType: /^text\/javascript; charset=utf-8$/, content: COMMAND_CENTER_WEBSOCKET_JS },
      { path: "/assets/pcm-capture-worklet.js", contentType: /^text\/javascript; charset=utf-8$/, content: COMMAND_CENTER_WORKLET_JS },
    ];
    for (const item of cases) {
      const response = await fetch(server.url + item.path);
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type") ?? "", item.contentType);
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(await response.text(), item.content);
    }

    const livekitPath = createRequire(import.meta.url).resolve("livekit-client");
    const livekitResponse = await fetch(server.url + "/vendor/livekit-client.js");
    assert.equal(livekitResponse.status, 200);
    assert.match(livekitResponse.headers.get("content-type") ?? "", /^text\/javascript; charset=utf-8$/);
    assert.deepEqual(Buffer.from(await livekitResponse.arrayBuffer()), await readFile(livekitPath));
  });
});

test("all static responses use a restrictive CSP without inline script or eval", async () => {
  await withServer(async (server) => {
    for (const path of ["/", "/assets/command-center.css", "/assets/command-center.js", "/assets/command-center-websocket.js", "/assets/pcm-capture-worklet.js", "/vendor/livekit-client.js", "/missing"]) {
      const response = await fetch(server.url + path);
      const csp = response.headers.get("content-security-policy") ?? "";
      assert.match(csp, /default-src 'none'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
    }
    const scripts = [...COMMAND_CENTER_HTML.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.equal(scripts.length, 3);
    for (const script of scripts) {
      assert.match(script[1] ?? "", /src="\/(?:assets\/command-center(?:-websocket)?|vendor\/livekit-client)\.js"/);
      assert.equal(script[2], "");
    }
    assert.doesNotMatch(COMMAND_CENTER_HTML, /<script\b[^>]*>(?!\s*<\/script>)/);
    assert.doesNotMatch(COMMAND_CENTER_JS, /\beval\s*\(|new Function\b/);
  });
});

test("raw and encoded path traversal is rejected and other files are not exposed", async () => {
  await withServer(async (server) => {
    const traversalPaths = [
      "/../package.json",
      "/assets/../package.json",
      "/assets/../../etc/passwd",
      "/%2e%2e/package.json",
      "/assets/%2e%2e/package.json",
      "/assets/%2E%2E%2Fpackage.json",
      "/assets\\..\\package.json",
    ];
    for (const path of traversalPaths) {
      const response = await rawRequest(server, path);
      assert.equal(response.status, 400, path);
      assert.doesNotMatch(response.body, /"name"\s*:\s*"kimi-crew"|root: current/);
    }
    const missing = await rawRequest(server, "/package.json");
    assert.equal(missing.status, 404);
    assert.equal(missing.body, "Not Found\n");
  });
});

test("only GET is allowed on known routes", async () => {
  await withServer(async (server) => {
    for (const path of ["/", "/assets/command-center.css", "/assets/command-center.js", "/assets/command-center-websocket.js", "/assets/pcm-capture-worklet.js", "/vendor/livekit-client.js"]) {
      const response = await rawRequest(server, path, "POST");
      assert.equal(response.status, 405);
      assert.equal(response.headers.allow, "GET");
    }
  });
});

test("page exposes labelled accessible task, approval, and voice controls", () => {
  const requiredIds = [
    "bearer-token",
    "task-objective",
    "conversation-journey",
    "conversation-next-card",
    "conversation-next-button",
    "conversation-agents",
    "composer-voice",
    "task-completion",
    "repository-id",
    "repository-root",
    "repository-branch",
    "repository-paths",
    "active-tasks",
    "blocked-tasks",
    "awaiting-tasks",
    "recent-tasks",
    "task-workers",
    "agent-list",
    "agent-activity",
    "agent-open-task",
    "nav-agent-count",
    "task-details",
    "steering-task-id",
    "steering-intent",
    "steering-instruction",
    "pending-approvals",
    "approval-decision",
    "approval-note",
    "connect-voice",
    "voice-turn-mode",
    "voice-agent-identity",
    "stt-provider-disclosure",
    "push-to-talk",
    "cancel-turn",
    "interim-transcript",
    "final-transcript",
    "voice-response",
    "voice-status",
    "interrupt-playback",
    "visual-output-mode",
    "latency-stages",
  ];
  for (const id of requiredIds) {
    assert.match(COMMAND_CENTER_HTML, new RegExp(`id="${id}"`), id);
  }
  const labelledControls = [
    "bearer-token",
    "task-objective",
    "repository-id",
    "repository-root",
    "repository-branch",
    "repository-paths",
    "steering-intent",
    "steering-instruction",
    "agent-search",
    "agent-filter",
    "approval-decision",
    "approval-note",
    "visual-output-mode",
    "voice-task-id",
    "voice-agent-identity",
  ];
  for (const id of labelledControls) {
    assert.match(COMMAND_CENTER_HTML, new RegExp(`<label for="${id}"`), id);
  }
  assert.match(COMMAND_CENTER_HTML, /id="push-to-talk"[^>]*aria-keyshortcuts="Space V"/);
  assert.match(COMMAND_CENTER_HTML, /id="interim-transcript"[^>]*aria-live="polite"/);
  assert.match(COMMAND_CENTER_HTML, /id="final-transcript"[^>]*aria-live="assertive"/);
  assert.match(COMMAND_CENTER_HTML, /OpenAI, configured and run by Kimi Crew/);
  assert.match(COMMAND_CENTER_HTML, /selected WebSocket or LiveKit transport/);
  assert.match(COMMAND_CENTER_JS, /createLocalTracks\(\{ audio:/);
  assert.match(COMMAND_CENTER_JS, /new window\.LivekitClient\.Room/);
  assert.match(COMMAND_CENTER_JS, /event\.key === "Escape"/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /localStorage/);
  assert.match(COMMAND_CENTER_JS, /sessionStorage\.setItem\("kimi-crew\.workspace-token"/);
  assert.match(COMMAND_CENTER_HTML, /id="remember-workspace" type="checkbox" checked/);
});

test("live task updates preserve selection, approval drafts, and last-good worker state", () => {
  assert.match(COMMAND_CENTER_JS, /const sequence = \+\+refreshSequence/);
  assert.match(COMMAND_CENTER_JS, /sequence !== refreshSequence/);
  assert.match(COMMAND_CENTER_JS, /const generation = \+\+selectionSequence/);
  assert.match(COMMAND_CENTER_JS, /generation !== selectionSequence/);
  assert.match(COMMAND_CENTER_JS, /details\.task\.version < selectedTaskDetails\.task\.version/);
  assert.match(COMMAND_CENTER_JS, /api\("\/v1\/workers"\)\.catch\(\(\) => undefined\)/);
  assert.match(COMMAND_CENTER_JS, /if \(workerResult\) workers =/);
  assert.match(COMMAND_CENTER_JS, /approvalDraftKey !== nextDraftKey/);
  assert.match(COMMAND_CENTER_JS, /event\.eventType === "ready" \|\| event\.data/);
  assert.match(COMMAND_CENTER_JS, /error\?\.status === 401/);
  assert.match(COMMAND_CENTER_JS, /renderConversationJourney\(task\)/);
  assert.match(COMMAND_CENTER_JS, /renderConversationNextAction\(task\)/);
  assert.match(COMMAND_CENTER_JS, /archivedVoiceExchanges\.get\(utteranceId\)/);
});

test("conversation intake handles read-only questions before task creation or steering", () => {
  assert.match(COMMAND_CENTER_JS, /api\("\/v1\/conversation"/);
  assert.match(COMMAND_CENTER_JS, /if \(conversation\.handled\)/);
  assert.match(COMMAND_CENTER_JS, /appendExchange\(objective, conversation\.text\)/);
  assert.match(COMMAND_CENTER_JS, /message: objective/);
});

test("Agents view renders durable live worker activity and links related tasks", () => {
  assert.match(COMMAND_CENTER_HTML, /data-view-target="agents"/);
  assert.match(COMMAND_CENTER_HTML, /id="agents" class="app-view"/);
  assert.match(COMMAND_CENTER_HTML, /Follow each worker from assignment to verified result/);
  assert.match(COMMAND_CENTER_HTML, /Worker-reported verification|Live activity/);
  assert.match(COMMAND_CENTER_JS, /api\("\/v1\/workers"\)/);
  assert.match(COMMAND_CENTER_JS, /function renderAgents\(\)/);
  assert.match(COMMAND_CENTER_JS, /function renderAgentDetail\(\)/);
  assert.match(COMMAND_CENTER_JS, /function renderTaskWorkers\(details\)/);
  assert.match(COMMAND_CENTER_JS, /worker\.result\.changedFiles/);
  assert.match(COMMAND_CENTER_JS, /worker\.result\.verification/);
  assert.match(COMMAND_CENTER_JS, /Worker-reported verification/);
  assert.match(COMMAND_CENTER_JS, /selectTask\(worker\.assignment\.taskId, true\)/);
  assert.match(COMMAND_CENTER_JS, /setInterval\(updateWorkerClocks, 1000\)/);
  assert.match(COMMAND_CENTER_JS, /\["conversation", "tasks", "agents", "approvals"\]/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /worker\.result\.verification[\s\S]{0,500}command\.stdout/);
});

test("voice data uses the shared topic and parses uppercase VoiceRuntimeEvent payloads", () => {
  assert.match(COMMAND_CENTER_JS, /const VOICE_TEXT_TOPIC = "kimi-crew\.voice\.text"/);
  assert.match(COMMAND_CENTER_JS, /if \(topic !== VOICE_TEXT_TOPIC\)/);
  assert.match(COMMAND_CENTER_JS, /handleVoiceEvent\(JSON\.parse\(new TextDecoder\(\)\.decode\(payload\)\)\)/);
  const eventTypes = [
    "TRANSCRIPT_INTERIM",
    "TRANSCRIPT_FINAL",
    "RESPONSE_READY",
    "FALLBACK_ACTIVATED",
    "PLAYBACK_STARTED",
    "PLAYBACK_STOPPED",
    "STALE_RESPONSE_SUPPRESSED",
    "ERROR",
  ];
  for (const type of eventTypes) {
    assert.match(COMMAND_CENTER_JS, new RegExp(`case "${type}"`), type);
  }
  assert.match(COMMAND_CENTER_JS, /event\.utteranceId/);
  assert.match(COMMAND_CENTER_JS, /event\.generation/);
  assert.match(COMMAND_CENTER_JS, /const data = event\.data/);
  assert.match(COMMAND_CENTER_JS, /TRANSCRIPT_INTERIM[\s\S]*data\.transcript/);
  assert.match(COMMAND_CENTER_JS, /TRANSCRIPT_FINAL[\s\S]*data\.transcript/);
  assert.match(COMMAND_CENTER_JS, /RESPONSE_READY[\s\S]*data\.text/);
  assert.match(COMMAND_CENTER_JS, /FALLBACK_ACTIVATED[\s\S]*data\.text/);
  for (const stage of ["endpointingMs", "transcriptionMs", "steeringMs", "responseMs", "endToEndAcknowledgmentMs", "ttsMs", "playbackStopMs"]) {
    assert.match(COMMAND_CENTER_JS, new RegExp(stage));
  }
});

test("browser voice capture has no second ASR or independent transcript submission", () => {
  assert.doesNotMatch(COMMAND_CENTER_JS, /SpeechRecognition|webkitSpeechRecognition|recognitionConstructor|startRecognition/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /submitFinalTranscript|afterVisiblePaint/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /publishData|publishVoice/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /topic: "crew\.voice"|crew\.voice\.transcript/);
  assert.match(COMMAND_CENTER_JS, /TRANSCRIPT_FINAL[\s\S]*setText\("interim-transcript", ""\)/);
  assert.match(COMMAND_CENTER_JS, /OpenAI STT transcription started in the agent/);
});

test("manual and hands-free operations use stable utterance IDs and native session RPC", () => {
  assert.match(COMMAND_CENTER_JS, /activeTurnId = crypto\.randomUUID\(\)/);
  assert.match(COMMAND_CENTER_JS, /latestUtteranceId = activeTurnId/);
  assert.match(COMMAND_CENTER_JS, /const payload = \{ utteranceId, \.\.\.\(taskId \? \{ taskId \} : \{\}\) \}/);
  assert.match(COMMAND_CENTER_JS, /room\.localParticipant\.performRpc\(\{ destinationIdentity: voiceAgentIdentity\(\), method, payload: JSON\.stringify\(payload\) \}\)/);
  for (const method of ["start_turn", "end_turn", "cancel_turn", "start_stream", "end_stream", "cancel_stream", "interrupt", "select_task", "clear_task"]) {
    assert.match(COMMAND_CENTER_JS, new RegExp(`performVoiceRpc\\("${method}"`), method);
  }
  assert.match(COMMAND_CENTER_JS, /if \(!manualTurnsEnabled\(\) && talking\)/);
  assert.match(COMMAND_CENTER_JS, /Listening… speak naturally, or click the orb to stop\./);
  assert.match(COMMAND_CENTER_JS, /async function endConversation\(\)[\s\S]*await stopMicrophone\(\)/);
  assert.match(COMMAND_CENTER_JS, /webSocketVoice && latestUtteranceId/);
});

test("voice session controls manual versus VAD behavior through a read-only display", () => {
  assert.match(COMMAND_CENTER_HTML, /<output id="voice-turn-mode"[^>]*>Hands-free conversation<\/output>/);
  assert.doesNotMatch(COMMAND_CENTER_HTML, /<select id="voice-turn-mode"/);
  assert.match(COMMAND_CENTER_JS, /function manualTurnsEnabled\(\) \{\s*return voiceSession\?\.turnDetection === "manual"/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /byId\("voice-turn-mode"\)\.value/);
  assert.match(COMMAND_CENTER_JS, /voiceSession = await api\("\/v1\/voice\/session"/);
  assert.match(COMMAND_CENTER_JS, /mode === "stt"/);
});

test("connect and disconnect reset generations, utterance IDs, transcripts, and playback", () => {
  assert.match(COMMAND_CENTER_JS, /function resetVoiceRuntimeState\(\) \{\s*latestGeneration = 0;\s*latestUtteranceId = "";\s*activeTurnId = "";\s*currentVoiceExchangeId = "";\s*archivedVoiceExchanges\.clear\(\);\s*clearPlayback\(\);/);
  assert.match(COMMAND_CENTER_JS, /resetVoiceRuntimeState\(\)[\s\S]*setText\("final-transcript", ""\)/);
  assert.match(COMMAND_CENTER_JS, /async function handleVoiceDisconnected[\s\S]*voiceSession = undefined;\s*resetVoiceRuntimeState\(\);/);
  assert.match(COMMAND_CENTER_JS, /async function connectVoiceSession\(\) \{[\s\S]*voiceSession = undefined;\s*resetVoiceRuntimeState\(\);/);
  assert.match(COMMAND_CENTER_JS, /shouldAutoConnectVoice && !voiceConnected\(\)[\s\S]*void connectVoiceSession\(\)/);
  assert.match(COMMAND_CENTER_JS, /byId\("disconnect-voice"\)\.addEventListener[\s\S]*shouldAutoConnectVoice = false/);
});

test("stale responses and stale fallbacks are ignored before updating runtime state", () => {
  assert.match(COMMAND_CENTER_JS, /function isStaleVisualEvent\(event\)[\s\S]*event\.type === "RESPONSE_READY" \|\| event\.type === "FALLBACK_ACTIVATED"[\s\S]*event\.generation < latestGeneration/);
  const handler = COMMAND_CENTER_JS.slice(COMMAND_CENTER_JS.indexOf("function handleVoiceEvent"));
  const staleReturn = handler.indexOf("if (isStaleVisualEvent(event))");
  const latestUtterance = handler.indexOf("latestUtteranceId = currentVoiceExchangeId || event.utteranceId");
  const latestGeneration = handler.indexOf("latestGeneration = Math.max");
  assert.ok(staleReturn >= 0 && latestUtterance > staleReturn && latestGeneration > staleReturn);
  assert.match(handler, /case "RESPONSE_READY":\s*visualResponse/);
  assert.match(handler, /case "FALLBACK_ACTIVATED":\s*visualResponse/);
});

test("voice failures release capture and permit an explicit retry while connected", () => {
  assert.match(COMMAND_CENTER_JS, /async function stopMicrophone\(\)[\s\S]*await track\.mute\(\)[\s\S]*unpublishTrack\(track, false\)[\s\S]*track\.stop\(\)/);
  assert.match(COMMAND_CENTER_JS, /async function failVoice[\s\S]*await stopMicrophone\(\)[\s\S]*resetTurnControls\(\)[\s\S]*byId\("push-to-talk"\)\.disabled = !voiceConnected\(\)/);
  assert.match(COMMAND_CENTER_JS, /await room\.localParticipant\.publishTrack\(localAudioTrack\)[\s\S]*catch \(error\) \{\s*await stopMicrophone\(\);\s*throw error/);
  assert.match(COMMAND_CENTER_JS, /async function interruptPlayback[\s\S]*catch \(error\) \{\s*await failVoice\(error, "playback"\)/);
});

test("missing LiveKit installation produces a safe service error", async () => {
  await withServer(async (server) => {
    const response = await fetch(server.url + "/vendor/livekit-client.js");
    assert.equal(response.status, 503);
    assert.equal(await response.text(), "LiveKit client is unavailable\n");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  }, { livekitClientPath: "/definitely/not/a/livekit-bundle.js" });
});


test("WebSocket browser transport uses authenticated tickets, PCM capture, RPC correlation, and generated playback", () => {
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /new WebSocket\(url\)/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /type: "authenticate", ticket: session\.ticket/);
  assert.doesNotMatch(COMMAND_CENTER_WEBSOCKET_JS, /access_token|localStorage|sessionStorage|SpeechRecognition/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /audioWorklet\.addModule/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /addModule\("\/assets\/pcm-capture-worklet\.js"\)/);
  assert.match(COMMAND_CENTER_WORKLET_JS, /new Int16Array\(input\.length\)/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /type: method,\s*requestId/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /type: "playback_done", utteranceId, generation/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /type: "playback_started", utteranceId: playback\.utteranceId, generation: playback\.generation/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /socket\.binaryType = "arraybuffer"/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /message\.type === "audio_start"/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /enqueueAudioChunk/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /createBufferSource/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /generation < this\.latestGeneration/);
  assert.match(COMMAND_CENTER_WEBSOCKET_JS, /callbacks\.visualOutput\(\)/);
  assert.match(COMMAND_CENTER_JS, /voiceSession\.transport === "websocket"/);
  assert.match(COMMAND_CENTER_JS, /webSocketVoice\.request\(method, payload\)/);
  assert.match(COMMAND_CENTER_JS, /performVoiceRpc\("start_stream", activeTurnId\)/);
  assert.match(COMMAND_CENTER_JS, /performVoiceRpc\("end_stream", utteranceId\)/);
});

test("generated browser JavaScript parses before it is served", () => {
  assert.doesNotThrow(() => new Function(COMMAND_CENTER_JS));
  assert.doesNotThrow(() => new Function(COMMAND_CENTER_WEBSOCKET_JS));
});

test("navigation switches real conversation, task, and approval views", () => {
  for (const view of ["conversation", "tasks", "approvals"]) {
    assert.match(COMMAND_CENTER_HTML, new RegExp(`id="${view}" class="app-view`));
    assert.match(COMMAND_CENTER_HTML, new RegExp(`data-view-target="${view}"`));
  }
  assert.match(COMMAND_CENTER_JS, /function showView\(view, updateHash = true\)/);
  assert.match(COMMAND_CENTER_JS, /section\.hidden = section\.id !== view/);
  assert.match(COMMAND_CENTER_JS, /window\.addEventListener\("hashchange"/);
  assert.match(COMMAND_CENTER_HTML, /id="task-search"/);
  assert.match(COMMAND_CENTER_HTML, /id="task-timeline"/);
  assert.match(COMMAND_CENTER_HTML, /id="approval-history"/);
});

test("task selection and composer input share voice and text context", () => {
  assert.match(COMMAND_CENTER_JS, /async function syncVoiceTask\(\)[\s\S]*voiceSession\.taskId = selectedTaskId/);
  assert.match(COMMAND_CENTER_JS, /performVoiceRpc\("select_task"[\s\S]*selectedTaskId/);
  assert.match(COMMAND_CENTER_JS, /if \(selectedTaskId\) \{\s*await api\("\/v1\/tasks\/" \+ encodeURIComponent\(selectedTaskId\) \+ "\/steering"/);
  assert.match(COMMAND_CENTER_JS, /data\.intent === "task" && event\.taskId/);
  assert.match(COMMAND_CENTER_JS, /function appendExchange\(userText, crewText\)/);
});

test("approval decisions expose context and use the authenticated typed endpoint", () => {
  assert.match(COMMAND_CENTER_JS, /function renderApprovalDetail\(\)/);
  assert.match(COMMAND_CENTER_JS, /data-approval-choice|setApprovalDecision/);
  assert.match(COMMAND_CENTER_JS, /"\/v1\/approvals\/" \+ encodeURIComponent\(approvalId\) \+ "\/decision"/);
  assert.match(COMMAND_CENTER_JS, /body: JSON\.stringify\(\{ decision, \.\.\.\(note \? \{ note \} : \{\}\) \}\)/);
  assert.doesNotMatch(COMMAND_CENTER_JS, /\.innerHTML\s*=/);
  assert.match(COMMAND_CENTER_HTML, /class="approval-history-disclosure"/);
  assert.match(COMMAND_CENTER_JS, /context\.commitMessage/);
  assert.match(COMMAND_CENTER_JS, /setText\("approval-history-count"/);
  assert.match(COMMAND_CENTER_CSS, /\.approval-card h3 \{ display: -webkit-box;/);
  assert.match(COMMAND_CENTER_CSS, /\.approval-card \{ min-width: 0; overflow: hidden;/);
  assert.match(COMMAND_CENTER_CSS, /\.approval-collection \{ position: sticky;/);
  assert.match(COMMAND_CENTER_CSS, /\.approval-value-list li span \{ display: block; min-width: 0; overflow-wrap: anywhere;/);
});
