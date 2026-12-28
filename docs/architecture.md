[← Back to the README](../README.md)

# Architecture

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
