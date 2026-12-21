export interface PlaybackSpeechHandle {
  interrupt(force?: boolean): unknown;
  addDoneCallback?(callback: () => void): void;
  done?(): boolean;
}

export interface PlaybackControllerOptions {
  now?: () => number;
}

export interface PlaybackSubmission<H extends PlaybackSpeechHandle> {
  accepted: boolean;
  generation: number;
  handle?: H;
}

export interface PlaybackInterruption {
  interruptedAt: number;
  stoppedAt: number;
  playbackStopMs: number;
  stoppedActive: boolean;
  discardedQueued: number;
  errors: readonly unknown[];
}

export interface PlaybackSnapshot<H extends PlaybackSpeechHandle> {
  generation: number;
  current?: H;
  queued: readonly H[];
  staleResponseSuppressions: number;
}

interface PlaybackItem<H extends PlaybackSpeechHandle> {
  generation: number;
  handle: H;
  completed: boolean;
}

export class PlaybackController<H extends PlaybackSpeechHandle = PlaybackSpeechHandle> {
  private readonly now: () => number;
  private generation = 0;
  private invalidatedThrough = 0;
  private currentItem: PlaybackItem<H> | undefined;
  private queuedItems: PlaybackItem<H>[] = [];
  private suppressed = 0;

  constructor(options: PlaybackControllerOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  get currentGeneration(): number {
    return this.generation;
  }

  get staleResponseSuppressions(): number {
    return this.suppressed;
  }

  get current(): H | undefined {
    return this.currentItem?.handle;
  }

  get queued(): readonly H[] {
    return this.queuedItems.map((item) => item.handle);
  }

  snapshot(): PlaybackSnapshot<H> {
    return {
      generation: this.generation,
      ...(this.current === undefined ? {} : { current: this.current }),
      queued: this.queued,
      staleResponseSuppressions: this.suppressed,
    };
  }

  beginResponse(): number {
    this.generation += 1;
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation && generation > this.invalidatedThrough;
  }

  submit(generation: number, text: string, say: (text: string) => H): PlaybackSubmission<H> {
    if (!this.isCurrent(generation)) {
      this.suppressed += 1;
      return { accepted: false, generation };
    }

    const handle = say(text);
    const tracked = this.track(generation, handle);
    if (tracked === undefined) {
      try {
        handle.interrupt(true);
      } catch {
      }
      return { accepted: false, generation };
    }
    return { accepted: true, generation, handle: tracked };
  }

  respond(text: string, say: (text: string) => H): PlaybackSubmission<H> {
    return this.submit(this.beginResponse(), text, say);
  }

  track(generation: number, handle: H): H | undefined {
    if (!this.isCurrent(generation)) {
      this.suppressed += 1;
      return undefined;
    }

    const item: PlaybackItem<H> = { generation, handle, completed: false };
    if (this.currentItem === undefined) {
      this.currentItem = item;
    } else {
      this.queuedItems.push(item);
    }

    if (handle.done?.() === true) {
      this.complete(handle);
    } else {
      handle.addDoneCallback?.(() => this.complete(handle));
    }
    return handle;
  }

  complete(handle: H): void {
    const item = this.currentItem?.handle === handle
      ? this.currentItem
      : this.queuedItems.find((candidate) => candidate.handle === handle);
    if (item === undefined || item.completed) {
      return;
    }

    item.completed = true;
    if (this.currentItem === item) {
      this.currentItem = undefined;
      this.promoteNext();
    } else {
      this.queuedItems = this.queuedItems.filter((candidate) => candidate !== item);
    }
  }

  async discard(generation: number): Promise<void> {
    const current = this.currentItem?.generation === generation ? this.currentItem : undefined;
    const queued = this.queuedItems.filter((item) => item.generation === generation);
    if (current !== undefined) {
      this.currentItem = undefined;
    }
    this.queuedItems = this.queuedItems.filter((item) => item.generation !== generation);
    if (current !== undefined) {
      this.promoteNext();
    }
    await Promise.allSettled(
      [...(current === undefined ? [] : [current.handle]), ...queued.map((item) => item.handle)]
        .map(async (handle) => handle.interrupt(true)),
    );
  }

  async interrupt(): Promise<PlaybackInterruption> {
    const interruptedAt = this.now();
    const active = this.currentItem;
    const queued = this.queuedItems;
    this.invalidatedThrough = Math.max(this.invalidatedThrough, this.generation);
    this.currentItem = undefined;
    this.queuedItems = [];

    const handles = [...(active === undefined ? [] : [active.handle]), ...queued.map((item) => item.handle)];
    const results = await Promise.allSettled(handles.map(async (handle) => handle.interrupt(true)));
    const stoppedAt = this.now();
    return {
      interruptedAt,
      stoppedAt,
      playbackStopMs: Math.max(0, stoppedAt - interruptedAt),
      stoppedActive: active !== undefined,
      discardedQueued: queued.length,
      errors: results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason),
    };
  }

  private promoteNext(): void {
    while (this.queuedItems.length > 0) {
      const next = this.queuedItems.shift()!;
      if (next.completed || !this.isCurrent(next.generation)) {
        continue;
      }
      this.currentItem = next;
      if (next.handle.done?.() === true) {
        this.complete(next.handle);
      }
      return;
    }
  }
}
