import { describe, expect, test } from "bun:test";
import { ScreenWakeLock, type WakeLockSentinelLike } from "./wakeLock";

class FakeSentinel implements WakeLockSentinelLike {
  released = false;
  releaseCount = 0;
  private releaseListener: (() => void) | null = null;

  async release(): Promise<void> {
    this.releaseCount++;
    this.released = true;
  }

  addEventListener(_type: "release", listener: () => void): void {
    this.releaseListener = listener;
  }

  /** Simulates the browser dropping the lock (e.g. tab hidden). */
  emitRelease(): void {
    this.released = true;
    this.releaseListener?.();
  }
}

interface Harness {
  lock: ScreenWakeLock;
  sentinels: FakeSentinel[];
  errors: unknown[];
  setVisible(visible: boolean): void;
  setError(error: unknown): void;
}

function createHarness(initialVisible = true): Harness {
  const sentinels: FakeSentinel[] = [];
  const errors: unknown[] = [];
  let visible = initialVisible;
  let requestError: unknown = null;

  const lock = new ScreenWakeLock({
    request: async () => {
      if (requestError) throw requestError;
      const sentinel = new FakeSentinel();
      sentinels.push(sentinel);
      return sentinel;
    },
    isVisible: () => visible,
    onError: (error) => errors.push(error),
  });

  return {
    lock,
    sentinels,
    errors,
    setVisible: (next) => {
      visible = next;
    },
    setError: (error) => {
      requestError = error;
    },
  };
}

describe("ScreenWakeLock", () => {
  test("acquires a lock when playback starts while visible", async () => {
    const harness = createHarness();

    await harness.lock.setPlaying(true);

    expect(harness.sentinels).toHaveLength(1);
    expect(harness.sentinels[0].released).toBe(false);
  });

  test("defers the lock while the tab is hidden", async () => {
    const harness = createHarness(false);

    await harness.lock.setPlaying(true);
    expect(harness.sentinels).toHaveLength(0);

    harness.setVisible(true);
    await harness.lock.handleVisibilityChange();
    expect(harness.sentinels).toHaveLength(1);
  });

  test("does not re-acquire on visibility change when paused", async () => {
    const harness = createHarness(false);

    await harness.lock.setPlaying(false);
    harness.setVisible(true);
    await harness.lock.handleVisibilityChange();

    expect(harness.sentinels).toHaveLength(0);
  });

  test("releases the lock when playback pauses", async () => {
    const harness = createHarness();
    await harness.lock.setPlaying(true);

    await harness.lock.setPlaying(false);

    expect(harness.sentinels).toHaveLength(1);
    expect(harness.sentinels[0].releaseCount).toBe(1);
    expect(harness.sentinels[0].released).toBe(true);
  });

  test("requests at most one lock at a time", async () => {
    const harness = createHarness();

    await Promise.all([harness.lock.setPlaying(true), harness.lock.setPlaying(true)]);
    await harness.lock.setPlaying(true);

    expect(harness.sentinels).toHaveLength(1);
  });

  test("re-acquires after the browser drops the lock", async () => {
    const harness = createHarness();
    await harness.lock.setPlaying(true);

    harness.sentinels[0].emitRelease();
    await harness.lock.setPlaying(true);

    expect(harness.sentinels).toHaveLength(2);
  });

  test("releases a late lock if playback stopped while requesting", async () => {
    const sentinel = new FakeSentinel();
    const request = Promise.withResolvers<FakeSentinel>();

    const lock = new ScreenWakeLock({
      request: () => request.promise,
      isVisible: () => true,
    });

    const starting = lock.setPlaying(true);
    // The request is now in flight; stopping playback before it resolves must
    // release the freshly granted sentinel instead of keeping the screen awake.
    await lock.setPlaying(false);

    request.resolve(sentinel);
    await starting;

    expect(sentinel.releaseCount).toBe(1);
  });

  test("reports refused requests without throwing", async () => {
    const harness = createHarness();
    const denied = new Error("NotAllowedError");
    harness.setError(denied);

    await harness.lock.setPlaying(true);

    expect(harness.errors).toEqual([denied]);
    expect(harness.sentinels).toHaveLength(0);
  });

  test("does not explicitly release on hide (browser drops it)", async () => {
    const harness = createHarness();
    await harness.lock.setPlaying(true);

    harness.setVisible(false);
    await harness.lock.handleVisibilityChange();

    expect(harness.sentinels[0].releaseCount).toBe(0);
  });
});
