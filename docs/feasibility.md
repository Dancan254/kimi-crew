# Milestone 0 feasibility record

Recorded on 2026-12-19 against the local installation.

## Environment

- Kimi Code CLI 2.10.1
- Node.js 22.18.0
- TypeScript strict ESM with Node built-in test runner and `node:sqlite`
- GitHub CLI 2.105.0
- Java 27.0.1 and Maven 3.9.10 for the reference fixture
- Linux bubblewrap available for read-only process reviews

## Decision

Kimi Crew owns durable coordinator state. Kimi Code is an execution provider behind `WorkerSession` and `WorkerAdapter`; Kimi Claw is not a core dependency.

ACP is the stable session boundary. The experimental local web API is used when busy-session steering is required and the installed ACP server does not advertise native steering. All web behavior is version-sensitive and must be checked against the running server's authenticated OpenAPI and AsyncAPI documents.

Sources:

- [Kimi ACP reference](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-acp.html)
- [Kimi server API](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/server-api.html)
- [Kimi command reference](https://www.kimi.com/code/docs/en/kimi-code-cli/reference/kimi-command.html)
- [Kimi Agent SDK](https://github.com/MoonshotAI/kimi-agent-sdk)
- [Ship Club v0.4.1](https://github.com/Dancan254/ship-club/tree/v0.4.1)

## Live ACP results

A real `kimi acp` subprocess completed `initialize`, `session/new`, streamed `session/update`, `session/prompt`, and `session/close`.

- Initialize reported `steeringSupported: false`.
- Session `session_4f59535b-51fb-4a75-b533-e0226bbc27b2` returned `ACP_OK` with stop reason `end_turn`.
- A second real session streamed generation, accepted `session/cancel`, and settled the original prompt as `CANCELLED`.

The smoke prompts prohibited tools and file edits. This proves the installed ACP session and generation-time cancellation boundary, not mid-tool steering.

## Live local-web results

The adapter used raw `prompt_id`/`content` REST requests and the authenticated WebSocket event stream. Accepted prompt responses were treated as submissions; prompt completion waited for correlated `turn.ended` events.

Observed with `kimi web --no-open --json`:

- Initial prompt: `COMPLETED`.
- Busy direct steer: accepted with status `running` and surfaced as injected by the adapter.
- Follow-up turn: `COMPLETED`.
- Abort: `CANCELLED` with reason `user_cancelled`.
- Correction and follow-up markers were observed in WebSocket text and the live turn-history endpoint.
- Server shutdown completed cleanly.

Session `session_d14d7608-91ac-4253-9969-3f6a5919e01d` recorded the busy steer as `placement: "opener"`. The first turn ended without emitting the requested correction marker; a follow-up turn executed the persisted correction. Therefore the current installation does not satisfy Gate B's required observed mid-task behavior change.

The documented `/messages` path returned 404 in this installation. Verification used `/api/v1/sessions/{id}/agents/main/turns`, which was present in the live OpenAPI document. This reinforces the need for live-schema compatibility tests.

## Ship Club boundary

Ship Club v0.4.1's tagged specification and evidence JSON Schemas are the interchange contract. Kimi Crew validates their structural and semantic rules directly and writes adjacent JSON artifacts. It does not copy Ship Club's agent instructions or claim that its internal validation is a real plugin Endgame invocation.

A real pinned Ship Club specification/review/Endgame run remains a Milestone 1 integration test.

## GitHub and voice boundaries

GitHub App installation tokens scoped to selected repositories are the preferred delivery authentication model. Real remote delivery must use a disposable repository with branch protection and required checks. No real GitHub side effect was performed during this feasibility work.

Local WebSockets are the default realtime transport when `OPENAI_API_KEY` is configured; LiveKit remains optional. WebSocket voice uses single-use tickets, PCM16 AudioWorklet capture, manual turns or energy VAD, and the same OpenAI STT/TTS boundary. Voice input enters the existing steering/task contracts and cannot authorize sensitive actions. The browser command center, turn handling, visible transcripts, task continuity, interruption/stale-audio controls, visual fallback, and durable latency traces have deterministic integration coverage, including real local WebSocket exchanges. See [voice.md](voice.md).

No speech-provider credentials were available for the recorded run. A production CLI/socket smoke and a headless-Chrome fake-microphone smoke passed against fake OpenAI-compatible endpoints. Real provider acceptance, interruption timing, and the 1.5-second p95 acknowledgment budget remain unmeasured. Two provider integration tests are separately identifiable and skipped unless `KIMI_CREW_VOICE_LIVE_TEST=1` is set with credentials. Gate C is therefore not yet passed.

The current LiveKit browser client declares Node 22.22 or newer. Earlier checks in this environment ran on Node 22.18 with an engine warning; clean installations should use the documented Node 22.22 prerequisite.

## Verification baseline

`npm test` reports 247 tests: 245 passing and two credential-dependent provider tests skipped. Coverage includes real temporary Git repositories, a real orchestrator-to-exact-commit-to-PR-policy composition test, scripted and real-socket WebSocket voice task/correction/cancel flows, and real Spring Boot HTTP integration tests. The deterministic reference demo observes the broken concurrent baseline, verifies the isolated fix, persists evidence, recovers SQLite state, and stops for human commit/PR action. `npm audit` reports zero vulnerabilities.

Gates A, B, and C are not yet fully passed. Remaining proof requires a real Kimi implementation run, an observed mid-task steering effect, a real Ship Club Endgame invocation, a real GitHub PR with checks and branch protection, and the real-provider voice acceptance/latency run.

## Execution update — 2026-12-20

The served runtime now supports opt-in sequential execution with `KIMI_CREW_EXECUTION=true`: read-only Kimi planning, typed specification approval, isolated Kimi implementation and independent review, exact-patch commit approval, and exact-action PR approval. The command center exposes the selected task’s journey, next approval, and worker activity inline as well as under Agents, and includes acceptance commands in specification approval context.

Headless ACP sessions default to the documented `KIMI_CODE_WATCH=0` setting. This resolved an observed `ENOSPC` file-watcher exhaustion failure without changing OS limits. Planner session creation and prompting share a deadline, early and late ACP process exits reject pending work, and bounded redacted stderr is retained as diagnostic evidence. See [Kimi environment variables](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/env-vars.html).

`KIMI_CREW_KIMI_LIVE_TEST=1 node --test dist/test/kimi-execution-live.test.js` passed against a disposable broken Node repository using Kimi Code 2.10.1. The run completed real planning, implementation, independent review, baseline and candidate checks, exact-patch committing, and PR-policy recording. Its PR gateway was fake, so no branch was pushed and no external PR was created. The candidate test was independently rerun and the default branch remained unchanged.

A real served run against `Dancan254/url-shortener` initially appeared to complete Kimi planning, isolated implementation, independent acceptance checks, independent review, and internal Endgame verification. The later real Ship Club 0.6.1 plugin Endgame rejected that candidate. Both required focused test methods were absent, so the exact focused Maven commands exited 0 while running zero tests. Ship Club's independent review also found an unbounded latch wait, potentially unbounded failure-path executor cleanup, and redirect assertions that did not independently verify the submitted URLs. The complete suite passed 84 tests and packaging passed, but AC-1 and AC-2 remained unverified. Kimi Crew attached the rejection evidence and moved the task to `BLOCKED`; no external branch or PR was created.

The verifier now rejects zero-test command outcomes before and after commit, an empty run does not qualify as a bug reproduction, task blockers prevent commits, and `AWAITING_HUMAN` can transition to `BLOCKED` when new evidence invalidates a candidate. Blocking also expires pending approvals. Served execution can require a pinned real Ship Club plugin through `KIMI_CREW_SHIP_CLUB_ROOT` and `KIMI_CREW_SHIP_CLUB_VERSION`. The gate uses the supported Kimi skills interface, writes durable artifacts, requires verified evidence and clean review, preserves directly observed checks, and fences any candidate mutation.

The opt-in disposable live Kimi flow was then run with the integrated pinned Ship Club 0.6.1 gate enabled. It passed end to end in 340 seconds: real planning, implementation, independent review, a separate real Ship Club verification worker, verified evidence, exact-patch local commit, and fake-gateway PR policy recording. The real Ship Club evidence record was persisted. No external branch or PR was created.

## Steering update — 2026-12-21

ACP same-session redirection now handles the installed provider's lack of native injection without losing the assignment. It cancels only the current generation, waits for the original prompt's cancellation response, resubmits the original content plus ordered corrections in the same session, discards obsolete partial output, and keeps observation listeners active after acceptance. Explicit cancellation remains a separate intent. Mid-tool corrections defer until tool completion, and rapid corrections supersede older steering operations deterministically.

The opt-in real ACP generation-time steering test initially exposed a cancellation race: the redirected prompt received `turn.agent_busy` because it was submitted before the cancelled turn settled. After the ordering fix, the test passed in 22.6 seconds. Session `session_e954464c-ffe3-40fb-b985-2a06006cc5fe` recorded `PROMPTED` with `cancel_continue`, a native `crew_steering_observed` update, and successful completion. The final files contained `original.txt=preserved`, `outcome.txt=CORRECTED`, and `correction.txt=applied`, proving that the correction changed subsequent behavior while retaining earlier valid work.

The clean source-only installation was verified with Node 22.22.0: `npm ci` completed in five seconds using the project CPU-default ONNX configuration, followed by the full suite in 43 seconds. The suite reports 295 tests: 291 passing and four opt-in integration tests skipped. The skipped tests are the real Kimi coding flow, real Kimi steering flow, real OpenAI speech-provider check, and real LiveKit room check. The real Kimi coding and steering flows were run separately and passed. Real GitHub PR/CI and physical-microphone/provider Gate C acceptance remain open.
