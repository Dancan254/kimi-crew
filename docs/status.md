[← Back to the README](../README.md)

# What has been proved so far

This repository contains a working **sequential Kimi Code execution path and reference demonstration**. It is an early implementation, not a production-ready autonomous engineering service.

## Verified locally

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

## Important boundaries

- The reference demo uses a **deterministic fixture worker**, clearly labeled in its evidence. It does not claim a real Kimi implementation run.
- Live Kimi ACP tests include read-only smoke coverage and a completed disposable Node coding flow. A real Kimi Spring Boot run against `Dancan254/url-shortener` produced a concurrent-allocation regression candidate, but a subsequent real Ship Club 0.6.1 Endgame rejected it: both required focused methods were absent, the focused commands ran zero tests despite exiting 0, and independent review found bounded-wait and redirect-assertion gaps. The task is blocked with its evidence; no external branch or PR has been created.
- Real Kimi ACP generation-time steering passed through same-session cancel-and-continue redirection in 22.6 seconds. The corrected turn produced the required changed file outcome and preserved earlier valid work; native observation was recorded. Rapid corrections, late observation, and mid-tool deferral have protocol coverage. Native injection remains unavailable in the installed ACP version, so the fallback is reported explicitly.
- A clean source-only checkout on Node 22.22.0 installed in five seconds and passed the full suite: 291 passing, four opt-in integration tests skipped, and zero failures. The real Kimi delivery/steering tests were also run separately and passed.
- GitHub and Telegram provider calls are tested through fakes or contract validation. A real GitHub PR/CI run remains release work. Real Ship Club plugin Endgame has been executed in both directions: it rejected the invalid Spring Boot candidate, and the disposable real Kimi delivery with the integrated pinned Ship Club gate passed in 340 seconds, including exact local commit and PR-policy delivery.
- WebSocket/LiveKit voice and the browser command center have deterministic tests, including real local socket exchanges. The voice-first desktop/mobile flow also passed a real OpenAI fake-microphone smoke run. Gate C remains open until a physical-microphone run records interruption behavior and p50/p95 latency. See [docs/voice.md](voice.md).
- Routine and learning safety behavior has deterministic tests; external GitHub routine execution is not yet demonstrated.

See [docs/feasibility.md](feasibility.md) for the live integration record.

## Next release gates

1. Complete the Spring Boot URL-shortener reference flow with real Kimi implementation and reviewer sessions on a disposable repository.
2. Prove observed generation-time and mid-tool steering behavior on a pinned Kimi version; retain visible deferral where unsupported.
3. Run real Ship Club Endgame, GitHub PR, required CI, and branch-protection verification.
4. Run the real microphone/WebSocket/OpenAI Gate C acceptance script and record stage p50/p95 latency, interruption timing, provider configuration, and sample sizes. Repeat on LiveKit when that transport is enabled.
5. Exercise real GitHub routine events and an approved learning prevention on a later task.
