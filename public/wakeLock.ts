/**
 * Keeps the screen awake while audio is playing. The Wake Lock API is only
 * available in secure contexts and is automatically dropped when the document
 * becomes hidden, so the lock must be re-requested when the tab returns.
 */
export interface WakeLockSentinelLike {
  readonly released: boolean;
  release(): Promise<void>;
  addEventListener?(type: "release", listener: () => void): void;
}

export interface ScreenWakeLockOptions {
  /** Requests a screen wake lock, e.g. `navigator.wakeLock.request("screen")`. */
  request: () => Promise<WakeLockSentinelLike>;
  /** Defaults to the document visibility state; injectable for tests. */
  isVisible?: () => boolean;
  /** Called when the browser refuses the request (battery saver, permissions). */
  onError?: (error: unknown) => void;
}

export class ScreenWakeLock {
  private readonly request: () => Promise<WakeLockSentinelLike>;
  private readonly isVisible: () => boolean;
  private readonly onError?: (error: unknown) => void;

  private desired = false;
  private sentinel: WakeLockSentinelLike | null = null;
  private pending: Promise<void> | null = null;

  constructor(options: ScreenWakeLockOptions) {
    this.request = options.request;
    this.isVisible = options.isVisible ?? (() => true);
    this.onError = options.onError;
  }

  /** Requests or releases the lock to match playback. */
  async setPlaying(playing: boolean): Promise<void> {
    this.desired = playing;
    if (!playing) {
      await this.release();
      return;
    }
    if (!this.isVisible()) return;
    await this.acquire();
  }

  /** Re-acquires after the tab returns to the foreground while playing. */
  async handleVisibilityChange(): Promise<void> {
    if (!this.desired || !this.isVisible()) return;
    await this.acquire();
  }

  private async acquire(): Promise<void> {
    // Browsers drop the lock when the document is hidden; trust the sentinel.
    if (this.sentinel?.released) this.sentinel = null;
    if (this.sentinel) return;
    if (this.pending) return this.pending;

    this.pending = (async () => {
      try {
        const sentinel = await this.request();
        // Playback may have stopped or the tab hidden while we waited.
        if (!this.desired || !this.isVisible()) {
          await releaseQuietly(sentinel);
          return;
        }
        this.sentinel = sentinel;
        sentinel.addEventListener?.("release", this.handleRelease);
      } catch (error) {
        this.onError?.(error);
      } finally {
        this.pending = null;
      }
    })();

    return this.pending;
  }

  private async release(): Promise<void> {
    const sentinel = this.sentinel;
    this.sentinel = null;
    if (!sentinel) return;
    await releaseQuietly(sentinel);
  }

  private readonly handleRelease = () => {
    this.sentinel = null;
  };
}

async function releaseQuietly(sentinel: WakeLockSentinelLike): Promise<void> {
  try {
    await sentinel.release();
  } catch {
    // Already released by the browser, or no longer owned by this document.
  }
}
