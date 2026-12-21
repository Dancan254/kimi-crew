# Voice interface

Kimi Crew provides local WebSocket voice by default and retains LiveKit as an optional transport. Both use the accessible browser command center, durable tasks, steering policy, visible transcripts, and text acknowledgments.

## Release status

Implemented and covered by deterministic tests:

- Local WebSocket microphone capture with manual push-to-talk or PCM energy-based VAD.
- Optional LiveKit microphone transport with Silero VAD, STT endpointing, or manual push-to-talk.
- OpenAI speech-to-text with one transcript source shared by the browser and coordinator.
- Concurrent speech-to-text requests with final transcripts submitted to the shared coordinator in spoken endpoint order.
- Cancellation of in-flight VAD transcription, including provider request abortion and late-result suppression.
- Spoken task intake, active-task steering, queueing, status, and cancellation with connection-scoped task continuity.
- Final transcript publication before task mutation.
- Concise deterministic responses without a second conversational model.
- Optional OpenAI text-to-speech with streaming PCM playback before the provider response completes, plus whole-file compatibility fallback.
- Actual browser playback-start reporting and immediate voice-in/visual-out fallback.
- Interruption of active speech, queued-audio disposal, and stale-response suppression by response generation.
- Durable endpointing, transcription, steering, response, TTS, playback, and interruption timestamps.
- Per-stage p50/p95 reports with sample sizes, provider configuration, and optional network labels.
- Voice-only denial of merge, deployment, credential, destructive, policy, and approval actions.

**Gate C is not yet passed.** The redesigned browser flow passed with real OpenAI speech and a fake microphone, including automatic voice connection and concise spoken acknowledgments. A physical-microphone acceptance run and measured real-provider p50/p95 latency sample are still required. Credential-gated provider integration tests are skipped by default.

## Prerequisites

- Node.js 22.22 or newer.
- A desktop browser with microphone and AudioWorklet support.
- An OpenAI API key, or an OpenAI-compatible speech gateway with compatible STT/TTS endpoints.
- The normal Kimi Crew repository allowlist and bearer token.
- LiveKit is needed only when the LiveKit transport is selected.

Kimi's hosted API does not currently provide ASR or TTS. Speech audio is processed by the configured OpenAI provider. Transcripts and timing metadata are stored in the Crew SQLite database; Kimi Crew does not add separate audio recording storage.

## Local WebSocket quick start

WebSockets require no separate voice worker or media server:

```bash
npm ci
cp repositories.example.json repositories.json
# Edit repositories.json for your local repository.

export KIMI_CREW_REPOSITORIES="$PWD/repositories.json"
export KIMI_CREW_TOKEN='replace-with-a-long-random-token'
export KIMI_CREW_DB="$PWD/.crew/crew.db"
export KIMI_CREW_VOICE_REPOSITORY='url-shortener'
export OPENAI_API_KEY='<your-speech-provider-key>'

npm start
```

When `OPENAI_API_KEY` is present, `KIMI_CREW_VOICE_TRANSPORT` defaults to `websocket`. Set it explicitly to make the configuration self-documenting:

```bash
export KIMI_CREW_VOICE_TRANSPORT=websocket
```

Open the printed URL and connect the workspace with the Crew bearer token. Voice connects automatically without requesting microphone access until you start a turn; if you disconnect it, use **Connect voice** to resume. Hands-free VAD is the default: click the orb once and speak naturally. The same stream remains open across responses, and new speech interrupts obsolete playback. Click the orb again to pause the conversation and release the microphone. Escape cancels the active turn.

Optional manual endpointing remains available for noisy environments or deterministic scripted runs:

```bash
export KIMI_CREW_TURN_DETECTION=manual
```

Hold the orb, Space while it is focused, or `V` outside a text field; release to transcribe and submit. Automatic endpointing uses bounded PCM energy detection with pre-roll and sustained-silence detection:

```bash
export KIMI_CREW_TURN_DETECTION=vad
```

For noisy environments or non-English speech, compare hands-free mode with LiveKit's Silero VAD during acceptance. Manual mode gives the most deterministic endpoint.

The browser captures mono PCM16 through an AudioWorklet. The server wraps each completed turn in WAV for STT, publishes the resulting final transcript, and only then calls the shared voice coordinator. Spoken turns are submitted in endpoint order even when transcription requests finish out of order. For WebSocket TTS, the provider streams PCM16 at 24 kHz; the server forwards generation-checked binary chunks and the browser schedules them through Web Audio, reporting playback only when audio actually starts. Whole-file audio remains a compatibility fallback.

### WebSocket authentication and limits

`POST /v1/voice/session` requires the normal command-center bearer token. It returns a short-lived, single-use ticket. The browser sends that ticket as the first WebSocket message at `/v1/voice/ws`; neither the Crew bearer token nor the ticket is placed in the WebSocket URL.

Cross-origin upgrades are rejected. Audio is bounded per turn, control messages are size-limited, and an unauthenticated socket closes after a timeout. Keep the default loopback bind for a personal installation. Use TLS (`https`/`wss`) and an authenticated reverse proxy if remote access is deliberately configured.

### Speech configuration

```bash
export OPENAI_BASE_URL='https://api.openai.com/v1'       # Optional compatible gateway
export OPENAI_STT_MODEL='gpt-4o-mini-transcribe'
export OPENAI_TTS_MODEL='gpt-4o-mini-tts'
export OPENAI_TTS_VOICE='alloy'
export KIMI_CREW_VOICE_NETWORK='local-dev'              # Optional latency-report label
```

## Optional LiveKit transport

Install and start a server using the [official local LiveKit instructions](https://docs.livekit.io/home/self-hosting/local/):

```bash
livekit-server --dev
```

Development mode uses `devkey` / `secret` and binds to `127.0.0.1:7880` by default. These credentials are for local development only.

Configure the control server:

```bash
export KIMI_CREW_VOICE_TRANSPORT=livekit
export LIVEKIT_URL='ws://127.0.0.1:7880'
export LIVEKIT_API_KEY='devkey'
export LIVEKIT_API_SECRET='secret'
export OPENAI_API_KEY='<your-speech-provider-key>'
export KIMI_CREW_TURN_DETECTION=vad

npm start
```

Use another terminal with the same environment to start the worker:

```bash
npm run voice
```

The worker registers as `kimi-crew-voice` by default. Room tokens request explicit dispatch to that agent. LiveKit supports `vad`, `manual`, and `stt` turn detection. The browser displays the server-selected mode read-only to prevent mode mismatches.

## Use voice for task supervision

1. Speak a new task:

   ```text
   Investigate duplicate short-code allocation in the URL shortener
   ```

2. Confirm that the final transcript appears before the task response.
3. Supply a correction:

   ```text
   Focus on a regression test before changing the implementation
   ```

4. Ask for status, then cancel if desired:

   ```text
   What is the task status
   Cancel the active task
   ```

The created task ID remains active for subsequent corrections and cancellation on the same voice connection. Explicit task switches are revisioned so a late response for task A cannot restore it after switching to task B. The interrupt button stops current and queued speech; text remains available.

## Visual-output and text-only fallback

Disable spoken output before starting the server:

```bash
export KIMI_CREW_TTS_ENABLED=false
```

Speech input, transcripts, task actions, and visual responses continue. TTS scheduling, browser decoding, or playback failures also produce a visual response. Long playback is not cut off by the acknowledgment latency budget.

If voice is not configured, `/v1/voice/*` returns `503 VOICE_UNAVAILABLE`; all text task and steering routes remain available. A speech-provider outage does not disable typed controls.

## Scripted voice tests without providers

The control API exposes a deterministic final-transcript boundary for testing the shared voice policy without STT/TTS:

```bash
curl -X POST "$CREW_URL/v1/voice/transcripts" \
  -H "Authorization: Bearer $KIMI_CREW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "utteranceId": "scripted-voice-001",
    "transcript": "Investigate the duplicate short-code race"
  }'
```

Reuse the returned task ID for a correction:

```bash
curl -X POST "$CREW_URL/v1/voice/transcripts" \
  -H "Authorization: Bearer $KIMI_CREW_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
    "utteranceId": "scripted-voice-002",
    "taskId": "<task-id>",
    "transcript": "Focus on the concurrent regression test"
  }'
```

Every request requires a stable, unique `utteranceId`. Exact retries with the same ID and payload do not create duplicate tasks or steering operations.

## Run provider integration tests

These tests make real, billable speech-provider calls. LiveKit room creation additionally requires LiveKit credentials:

```bash
export KIMI_CREW_VOICE_LIVE_TEST=1
export OPENAI_API_KEY='<your-speech-provider-key>'
export LIVEKIT_URL='ws://127.0.0.1:7880'
export LIVEKIT_API_KEY='devkey'
export LIVEKIT_API_SECRET='secret'

npm run build
node --test --test-reporter=spec dist/test/voice-provider.integration.test.js
```

The speech test synthesizes a short phrase and transcribes it. The LiveKit test creates and deletes a disposable room. Neither replaces a real microphone steering run.

## Collect Gate C latency evidence

After real spoken utterances, query:

```bash
curl "$CREW_URL/v1/voice/latency" \
  -H "Authorization: Bearer $KIMI_CREW_TOKEN"
```

When `KIMI_CREW_VOICE_NETWORK` is configured, filter with the same label:

```bash
curl "$CREW_URL/v1/voice/latency?network=local-dev" \
  -H "Authorization: Bearer $KIMI_CREW_TOKEN"
```

The report contains total and per-stage sample sizes, p50/p95, transport and URL, STT/TTS provider and model, and turn-detection configuration. Stages include endpointing, transcription, steering, response, end-to-end acknowledgment, TTS scheduling, and playback stop.

Record network conditions and whether output used TTS or visual fallback. The 1.5-second target applies to end-of-speech through concise acknowledgment; it does not impose a maximum playback duration. The interruption target is 300 ms or less on the agreed demonstration setup.

## Gate C acceptance run

On the pinned demonstration setup, verify all of the following on the enabled transport:

1. A spoken task creates exactly one task and displays its transcript.
2. A spoken correction affects that same task.
3. Status, queue, steer, cancel, negated cancellation, and common cancellation inflections are classified correctly.
4. Interruption stops current playback and discards obsolete queued audio.
5. Spoken merge, deployment, credential, destructive, policy, and approval requests perform no sensitive action.
6. Disabling TTS preserves voice input and visual responses; disabling speech providers preserves all text controls.
7. Reconnecting starts with fresh playback generations and task context remains correct.
8. Latency evidence includes stage p50/p95, per-stage sample sizes, network, and provider configuration.

Until this run is recorded with real providers and microphone audio, describe voice as implemented with deterministic integration coverage and live acceptance pending.
