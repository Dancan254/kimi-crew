[← Back to the README](../README.md)

# Control API and CLI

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

Open the server URL in a browser for the voice-first conversation workspace, task intake, searchable task inspection with timelines and evidence, typed approvals, shared text/voice task steering, hands-free microphone capture, visible transcripts, playback interruption, and visual-output fallback. The selected task’s delivery journey, next approval, and task-specific live agents also appear inline in the conversation. The **Agents** view shows active and finished workers, elapsed time, branches, concise session/tool activity, changed files, and worker-reported results through authenticated live updates. Activity records are durable and survive coordinator restarts; raw transcripts, chain-of-thought, and bulk tool output are not imported into the view. Workspace authentication loads the repository scope and connects voice automatically; same-tab reload persistence uses session storage only and can be disabled before connecting. microphone permission is requested only when you explicitly start capture. Hands-free VAD is the default, with manual push-to-talk available. Spoken acknowledgments are concise and do not read raw task IDs. Voice setup and provider tests are documented in [docs/voice.md](voice.md).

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
