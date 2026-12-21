# Kimi Crew

Kimi Crew is a local-first, evidence-first engineering coordinator for Kimi Code. It owns durable task state, delegates bounded work to isolated workers, reruns acceptance checks independently, and requires explicit human approval before commits and pull requests.

This is an independent community project. It is not an official Kimi or Moonshot AI product, and no official endorsement is implied.

## Current status

This repository contains a working **sequential Kimi Code execution path and reference demonstration**. It is an early implementation, not a production-ready autonomous engineering service.

Verified locally:

- Durable SQLite task state, audited transitions, idempotent intake, optimistic concurrency, approval history, steering timelines, and restart fencing.
- Ship Club 1.0 specification and evidence contracts with semantic validation.
- One isolated Git worktree per implementation attempt, writable-path checks, structured worker results, independent verification, and read-only process review through bubblewrap.
- Exact-patch commit approval: the committed diff must be byte-identical to the reviewed diff, followed by fresh acceptance checks and commit-bound evidence.
- Pull-request policy and reconciliation through injected Git/GitHub boundaries. No merge or deployment API is provided.
- Authenticated loopback HTTP intake, status, approvals, steering, and SSE; an authorized-private-chat Telegram connector with fake-transport tests.
- Signed GitHub webhook verification, durable idempotent routines, budgets, pause/resume, corrections, and human-approved learning proposals.
- Real Kimi Code ACP session creation, streaming, and generation-time cancellation with the installed CLI.
- Opt-in served execution from browser/voice intake through read-only Kimi planning, specification approval, isolated Kimi implementation and review, exact-patch commit approval, and exact-action PR approval. A disposable live Node fixture passed this full flow with real Kimi planning, implementation, review, and commit; its PR gateway remained fake to prevent external side effects.
- Real Kimi local-web prompt, busy-steer submission, follow-up, and abort flows using the authenticated REST/WebSocket protocol.
- Local WebSocket and optional LiveKit voice intake and steering, OpenAI STT with ordered, cancellable turns and streaming PCM TTS with whole-file fallback, visible transcripts, interruption/stale-audio controls, an accessible browser command center, and durable per-stage voice latency reports. These paths have deterministic integration coverage and a real OpenAI fake-microphone smoke run; physical-microphone and measured-latency acceptance remain pending.

Important boundaries:

- The reference demo uses a **deterministic fixture worker**, clearly labeled in its evidence. It does not claim a real Kimi implementation run.
- Live Kimi ACP tests include read-only smoke coverage and a completed disposable Node coding flow. A real Kimi Spring Boot run against `Dancan254/url-shortener` produced a concurrent-allocation regression candidate, but a subsequent real Ship Club 0.6.1 Endgame rejected it: both required focused methods were absent, the focused commands ran zero tests despite exiting 0, and independent review found bounded-wait and redirect-assertion gaps. The task is blocked with its evidence; no external branch or PR has been created.
- Real Kimi ACP generation-time steering passed through same-session cancel-and-continue redirection in 22.6 seconds. The corrected turn produced the required changed file outcome and preserved earlier valid work; native observation was recorded. Rapid corrections, late observation, and mid-tool deferral have protocol coverage. Native injection remains unavailable in the installed ACP version, so the fallback is reported explicitly.
- A clean source-only checkout on Node 22.22.0 installed in five seconds and passed the full suite: 291 passing, four opt-in integration tests skipped, and zero failures. The real Kimi delivery/steering tests were also run separately and passed.
- GitHub and Telegram provider calls are tested through fakes or contract validation. A real GitHub PR/CI run remains release work. Real Ship Club plugin Endgame has been executed in both directions: it rejected the invalid Spring Boot candidate, and the disposable real Kimi delivery with the integrated pinned Ship Club gate passed in 340 seconds, including exact local commit and PR-policy delivery.
- WebSocket/LiveKit voice and the browser command center have deterministic tests, including real local socket exchanges. The voice-first desktop/mobile flow also passed a real OpenAI fake-microphone smoke run. Gate C remains open until a physical-microphone run records interruption behavior and p50/p95 latency. See [docs/voice.md](docs/voice.md).
- Routine and learning safety behavior has deterministic tests; external GitHub routine execution is not yet demonstrated.

See [docs/feasibility.md](docs/feasibility.md) for the live integration record.

## Prerequisites

- Node.js 22.22 or newer. The persistence layer uses `node:sqlite`; the current LiveKit browser client declares Node 22.22 or newer.
- npm and Git.
- Linux with bubblewrap (`bwrap`) for process-backed read-only reviewers. Missing bubblewrap fails closed unless a caller explicitly disables the review sandbox.
- Java 17+ and Maven for the Spring Boot reference fixture. Java 27 and Maven 3.9.10 were used in the recorded run.
- Kimi Code 2.10.1 or newer for Kimi adapters. Use the running server's OpenAPI/AsyncAPI documents for web compatibility.
- GitHub CLI (`gh`) and authenticated credentials for the concrete PR delivery adapter. Execution can plan without them, but implementation requires a GitHub origin or `KIMI_CREW_GITHUB_REPOSITORY`; deterministic tests do not need GitHub credentials.

## Install and verify

```bash
npm ci
npm test
```

The suite builds strict TypeScript and runs contract, adapter, security, recovery, real-Git, and real Maven HTTP integration tests. The initial Maven run may download Spring Boot dependencies. The included `.npmrc` skips `onnxruntime-node`'s optional CUDA download and uses its bundled CPU runtime, which is sufficient for the default WebSocket transport and local Silero turn detection.

Run the separately identified live Kimi coding flow with an authenticated Kimi CLI:

```bash
npm run build
KIMI_CREW_KIMI_LIVE_TEST=1 node --test dist/test/kimi-execution-live.test.js
```

It creates a disposable broken Node repository and uses real Kimi planning, implementation, independent review, acceptance checks, and exact-patch commits. Its PR gateway is fake, so the live test never pushes or creates a GitHub PR.

## Run the reference defect

```bash
npm run demo
```

The demo copies `fixtures/url-shortener` into a disposable Git repository and performs this sequence:

1. Creates and explicitly approves a testable specification.
2. Observes duplicate short-code allocation through concurrent HTTP requests on broken main.
3. Applies an atomic `AtomicLong.getAndIncrement()` fix in an isolated feature worktree.
4. Independently reruns concurrent-uniqueness and normal-allocation/redirect HTTP tests.
5. Performs read-only review, validates Endgame evidence, and persists the complete task record.
6. Reopens SQLite to prove recovery and stops at `AWAITING_HUMAN`.

It prints a built/verified/blocked report and paths to the specification, command evidence, review, Endgame record, and candidate patch. It does not commit, push, or open a PR.

## Serve the control API

Create a repository allowlist based on `repositories.example.json`. Every root must be absolute after local resolution, and clients can create tasks only for configured repository IDs.

```bash
cp repositories.example.json repositories.json
# Edit repositories.json for local repositories.

export KIMI_CREW_REPOSITORIES="$PWD/repositories.json"
export KIMI_CREW_TOKEN='replace-with-a-long-random-token'
export KIMI_CREW_DB="$PWD/.crew/crew.db"
export KIMI_CREW_EXECUTION=true
npm start
```

The server binds to `127.0.0.1` and an available port by default. Do not expose it to an untrusted network. The token is required in the `Authorization: Bearer` header; query-string tokens and CORS are disabled.

Simple greetings and read-only questions about tasks, agents, approvals, or the selected task are answered directly from current state without creating a task or invoking Kimi. With `KIMI_CREW_EXECUTION=true`, actionable new browser, Telegram, and voice tasks enter a sequential execution queue. A read-only Kimi specifier creates a durable Ship Club specification and acceptance commands. Implementation starts only after typed specification approval. The coordinator then observes the baseline, runs isolated Kimi implementation and independent review, and requests separate exact-patch commit and exact-action PR approvals. Worker activity appears under **Agents** throughout. No merge or deployment is performed.

Execution uses `kimi` by default; set `KIMI_CREW_KIMI_COMMAND` to override it. Headless ACP planners, workers, and reviewers default to `KIMI_CODE_WATCH=0` to avoid filesystem-watcher exhaustion; set `KIMI_CODE_WATCH` explicitly if live config reloads are required. Planner session creation and prompts share the configured planning deadline, unexpected ACP exits reject pending work, and bounded redacted stderr is attached to blocked-task diagnostics. A malformed planner response receives one read-only structured-result recovery request, capped at 60 seconds within the planning deadline. The target repository must be a Git repository with a committed default branch and a GitHub `origin`, or set `KIMI_CREW_GITHUB_REPOSITORY=owner/name`. `KIMI_CREW_WORKER_TIMEOUT_MS`, `KIMI_CREW_PLANNER_TIMEOUT_MS`, `KIMI_CREW_VERIFICATION_TIMEOUT_MS`, and `KIMI_CREW_WORKTREE_PARENT` configure bounded execution. Worker permission handling denies commits, pushes, merges, publishing, deployment, and destructive commands; those actions remain outside worker control. If the implementation turn completes its edits but the final model response fails, Kimi Crew makes one same-session structured-result recovery request without repeating implementation, capped at 60 seconds within the original worker deadline. If independent acceptance checks fail, served execution allows one bounded correction in the same worktree, capped at three minutes, and reruns the unchanged approved checks before independent review. Acceptance commands that exit 0 after executing zero tests are treated as failed verification; an empty run is also not accepted as a bug reproduction.

When ACP does not advertise native steering, `steer` uses same-session cancel-and-continue redirection: it stops only the active generation, waits for that turn to settle, resubmits the original assignment together with the correction, and preserves the isolated worktree and session context. The timeline distinguishes this fallback from native injection and explicit cancellation, records a later observed update, and supersedes older rapid corrections deterministically. Mid-tool corrections remain deferred until the tool returns. Obsolete partial model output is discarded before the corrected structured result is parsed.

To require the real Ship Club plugin Endgame after Kimi Crew's independent checks and reviewer, configure a pinned installation:

```bash
export KIMI_CREW_SHIP_CLUB_ROOT=/absolute/path/to/ship-club
export KIMI_CREW_SHIP_CLUB_VERSION=0.6.1
export KIMI_CREW_SHIP_CLUB_ARTIFACT_ROOT="$PWD/.crew/ship-club"
```

The root and version must be configured together. Kimi Crew loads Ship Club's Kimi skills through the supported `--skills-dir` interface, starts each gate with an unverified evidence document, requires actual passing checks and a clean review, stores the resulting artifacts, and verifies that Endgame did not change the candidate. The final task evidence retains Kimi Crew's directly observed acceptance commands. A failed, unverified, missing, or version-mismatched plugin gate blocks delivery.

Example intake:

```bash
curl -X POST "$CREW_URL/v1/tasks" \
  -H "Authorization: Bearer $KIMI_CREW_TOKEN" \
  -H "Idempotency-Key: intake-001" \
  -H "Content-Type: application/json" \
  -d '{
    "objective": "Fix the reproduced allocation race",
    "repository": {
      "id": "url-shortener",
      "root": "/srv/url-shortener",
      "defaultBranch": "main",
      "writablePaths": ["src/**"]
    }
  }'
```

Other routes:

- `GET /v1/repositories` for authenticated command-center repository bootstrap
- `GET /v1/tasks` and `GET /v1/tasks/:id`
- `GET /v1/workers` for durable worker assignments, live activity, and structured results
- `POST /v1/tasks/:id/steering` with `steer`, `queue`, `cancel`, or `status`
- `GET /v1/approvals` and `POST /v1/approvals/:id/decision`
- `GET /v1/events` for authenticated SSE
- `POST /v1/voice/session` for short-lived WebSocket tickets or dispatched LiveKit sessions
- `WS /v1/voice/ws` for authenticated local PCM voice transport
- `POST /v1/voice/transcripts` for scripted voice-policy tests with stable utterance IDs
- `GET /v1/voice/latency` for provider-labelled per-stage p50/p95 reports

Open the server URL in a browser for the voice-first conversation workspace, task intake, searchable task inspection with timelines and evidence, typed approvals, shared text/voice task steering, hands-free microphone capture, visible transcripts, playback interruption, and visual-output fallback. The selected task’s delivery journey, next approval, and task-specific live agents also appear inline in the conversation. The **Agents** view shows active and finished workers, elapsed time, branches, concise session/tool activity, changed files, and worker-reported results through authenticated live updates. Activity records are durable and survive coordinator restarts; raw transcripts, chain-of-thought, and bulk tool output are not imported into the view. Workspace authentication loads the repository scope and connects voice automatically; same-tab reload persistence uses session storage only and can be disabled before connecting. microphone permission is requested only when you explicitly start capture. Hands-free VAD is the default, with manual push-to-talk available. Spoken acknowledgments are concise and do not read raw task IDs. Voice setup and provider tests are documented in [docs/voice.md](docs/voice.md).

Voice credentials, when configured, can submit steering but cannot read tasks or decide approvals. Voice-only merge, deployment, policy, and other sensitive authorization are not available.

## CLI

```bash
node dist/src/cli.js list
node dist/src/cli.js status <taskId>
node dist/src/cli.js steer <taskId> status
node dist/src/cli.js steer <taskId> steer "Keep the existing valid edits and narrow the fix"
node dist/src/cli.js steer <taskId> queue "Run the broader tests after this turn"
node dist/src/cli.js steer <taskId> cancel
node dist/src/cli.js approve <approvalId>
```

`KIMI_CREW_DB` selects the database. Steering submitted without an active native worker is visibly deferred. Status is served from durable task state without model reasoning.

## Architecture

```text
HTTP / Telegram / CLI / WebSocket / LiveKit voice
                    │
             CoordinatorControl
                    │
        Durable Coordinator + SQLite
                    │
        Specification and approval gates
                    │
              Orchestrator
          ┌─────────┼──────────┐
          │         │          │
      Kimi ACP   Git worktree  Evidence
      or web     isolation     and review
          │         │          │
          └─────────┼──────────┘
                    │
       Exact-patch commit → PR approval
```

Key modules:

- `src/contracts.ts` — versioned product and Ship Club-compatible contracts.
- `src/coordinator.ts`, `src/store.ts` — state, audit, evidence, approvals, and recovery.
- `src/adapters/kimi-acp.ts`, `src/adapters/kimi-web.ts` — supported public Kimi interfaces.
- `src/kimi-worker.ts`, `src/steering.ts` — worker and active-session bridges.
- `src/execution-planner.ts`, `src/execution-service.ts`, `src/execution-runtime.ts` — read-only Kimi planning, durable execution scheduling, permission policy, and served runtime composition.
- `src/orchestrator.ts`, `src/evidence.ts`, `src/verification.ts` — baseline, independent checks, zero-test detection, review, and Endgame.
- `src/ship-club-endgame.ts` — pinned real Ship Club plugin verification and evidence artifacts.
- `src/commit.ts`, `src/delivery.ts`, `src/delivery-adapters.ts` — exact-change human delivery gates and concrete Git/GitHub CLI adapters.
- `src/routines.ts`, `src/learning.ts` — bounded proactive work and approved prevention.
- `src/voice-websocket.ts`, `src/voice-openai.ts`, `src/voice-pcm.ts` — local authenticated voice transport, speech provider, WAV encoding, and VAD.
- `src/voice-agent.ts`, `src/voice-livekit.ts` — optional LiveKit transport and shared speech runtime.
- `src/voice-coordinator.ts`, `src/voice-store.ts` — shared task policy, durable transcripts, and latency traces.
- `src/command-center.ts` — authenticated task control and accessible voice UI assets.

## Safety model

Workers receive bounded assignments and isolated working directories. Agent claims are informational; completion requires observed command results and independent review. Repository and writable-path allowlists deny by default at the served intake and candidate boundaries. Process-backed reviewers fail closed without their read-only sandbox.

Commit and PR approvals are separate and bind to exact action content. Default branches cannot be pushed by the delivery service. GitHub branch protection and required checks remain the merge authority. There is no automatic merge, deployment, policy mutation, or skill mutation.

Evidence is integrity-hashed and redacted for common credential formats. Redaction is a disclosure control, not a replacement for sandboxing and credential isolation.

## Next release gates

1. Complete the Spring Boot URL-shortener reference flow with real Kimi implementation and reviewer sessions on a disposable repository.
2. Prove observed generation-time and mid-tool steering behavior on a pinned Kimi version; retain visible deferral where unsupported.
3. Run real Ship Club Endgame, GitHub PR, required CI, and branch-protection verification.
4. Run the real microphone/WebSocket/OpenAI Gate C acceptance script and record stage p50/p95 latency, interruption timing, provider configuration, and sample sizes. Repeat on LiveKit when that transport is enabled.
5. Exercise real GitHub routine events and an approved learning prevention on a later task.

## License

MIT. See [LICENSE](LICENSE).
