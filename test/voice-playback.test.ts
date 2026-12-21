import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { PlaybackController, type PlaybackSpeechHandle } from "../src/voice-playback.js";

class FakeSpeechHandle implements PlaybackSpeechHandle {
  readonly interrupts: boolean[] = [];
  private readonly callbacks = new Set<() => void>();
  private completed = false;

  interrupt(force?: boolean): void {
    this.interrupts.push(force ?? false);
    this.finish();
  }

  addDoneCallback(callback: () => void): void {
    this.callbacks.add(callback);
  }

  done(): boolean {
    return this.completed;
  }

  finish(): void {
    if (this.completed) {
      return;
    }
    this.completed = true;
    for (const callback of this.callbacks) {
      callback();
    }
  }
}

describe("PlaybackController", () => {
  it("uses monotonically increasing response generations and tracks current and queued speech", () => {
    const playback = new PlaybackController<FakeSpeechHandle>();
    const first = new FakeSpeechHandle();
    const second = new FakeSpeechHandle();
    const spoken: string[] = [];

    const firstGeneration = playback.beginResponse();
    const secondGeneration = playback.beginResponse();
    assert.equal(secondGeneration, firstGeneration + 1);
    assert.equal(playback.submit(firstGeneration, "old", () => {
      spoken.push("old");
      return first;
    }).accepted, false);

    assert.equal(playback.submit(secondGeneration, "first", () => {
      spoken.push("first");
      return first;
    }).accepted, true);
    assert.equal(playback.submit(secondGeneration, "second", () => {
      spoken.push("second");
      return second;
    }).accepted, true);

    assert.deepEqual(spoken, ["first", "second"]);
    assert.equal(playback.current, first);
    assert.deepEqual(playback.queued, [second]);
    assert.equal(playback.staleResponseSuppressions, 1);

    first.finish();
    assert.equal(playback.current, second);
    assert.deepEqual(playback.queued, []);
    second.finish();
    assert.equal(playback.current, undefined);
  });

  it("force-stops active speech, discards queued speech, and records interruption-to-stop time", async () => {
    const times = [1_000, 1_018];
    const playback = new PlaybackController<FakeSpeechHandle>({ now: () => times.shift() ?? 1_018 });
    const generation = playback.beginResponse();
    const active = new FakeSpeechHandle();
    const queued = [new FakeSpeechHandle(), new FakeSpeechHandle()];
    playback.track(generation, active);
    for (const handle of queued) {
      playback.track(generation, handle);
    }

    const interruption = await playback.interrupt();
    assert.deepEqual(active.interrupts, [true]);
    assert.deepEqual(queued.map((handle) => handle.interrupts), [[true], [true]]);
    assert.equal(interruption.interruptedAt, 1_000);
    assert.equal(interruption.stoppedAt, 1_018);
    assert.equal(interruption.playbackStopMs, 18);
    assert.equal(interruption.stoppedActive, true);
    assert.equal(interruption.discardedQueued, 2);
    assert.deepEqual(interruption.errors, []);
    assert.equal(playback.current, undefined);
    assert.deepEqual(playback.queued, []);
  });

  it("suppresses late responses from an interrupted generation", async () => {
    const playback = new PlaybackController<FakeSpeechHandle>();
    const interrupted = playback.beginResponse();
    await playback.interrupt();
    let called = false;

    const result = playback.submit(interrupted, "late", () => {
      called = true;
      return new FakeSpeechHandle();
    });
    assert.equal(result.accepted, false);
    assert.equal(called, false);
    assert.equal(playback.staleResponseSuppressions, 1);

    const current = playback.beginResponse();
    assert.equal(playback.submit(current, "current", () => new FakeSpeechHandle()).accepted, true);
  });

  it("discards only the requested generation", async () => {
    const playback = new PlaybackController<FakeSpeechHandle>();
    const oldGeneration = playback.beginResponse();
    const old = new FakeSpeechHandle();
    playback.track(oldGeneration, old);
    const newGeneration = playback.beginResponse();
    const current = new FakeSpeechHandle();
    playback.track(newGeneration, current);

    await playback.discard(oldGeneration);
    assert.deepEqual(old.interrupts, [true]);
    assert.deepEqual(current.interrupts, []);
    assert.equal(playback.current, current);
  });

  it("stops a handle if scheduling becomes stale during say", () => {
    const playback = new PlaybackController<FakeSpeechHandle>();
    const generation = playback.beginResponse();
    const handle = new FakeSpeechHandle();
    const result = playback.submit(generation, "stale", () => {
      playback.beginResponse();
      return handle;
    });

    assert.equal(result.accepted, false);
    assert.deepEqual(handle.interrupts, [true]);
    assert.equal(playback.staleResponseSuppressions, 1);
  });

  it("attempts every stop even when a speech handle fails", async () => {
    const playback = new PlaybackController<FakeSpeechHandle>();
    const generation = playback.beginResponse();
    const active = new FakeSpeechHandle();
    const queued = new FakeSpeechHandle();
    const failure = new Error("stop failed");
    active.interrupt = () => {
      throw failure;
    };
    playback.track(generation, active);
    playback.track(generation, queued);

    const interruption = await playback.interrupt();
    assert.deepEqual(interruption.errors, [failure]);
    assert.deepEqual(queued.interrupts, [true]);
    assert.equal(interruption.discardedQueued, 1);
  });
});
