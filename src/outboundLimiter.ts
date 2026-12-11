export interface OutboundLimiterOptions {
  requestsPerSecond: number;
  maxConcurrent: number;
  maxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
  rateLimitCooldownMs: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export class BandcampRateLimitError extends Error {
  readonly retryAfterMs: number;

  constructor(retryAfterMs: number) {
    super("Bandcamp is limiting requests. Please try again shortly.");
    this.name = "BandcampRateLimitError";
    this.retryAfterMs = Math.max(0, Math.ceil(retryAfterMs));
  }
}

export class BandcampUpstreamError extends Error {
  constructor(message = "Bandcamp is temporarily unavailable.") {
    super(message);
    this.name = "BandcampUpstreamError";
  }
}

interface QueueEntry<T> {
  task: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Process-wide paced concurrency limiter. Waiting requests do not occupy a
 * concurrency slot, and a Bandcamp 429 cooldown pauses every worker together.
 */
export class OutboundLimiter<T = unknown> {
  private options: Required<OutboundLimiterOptions>;
  private readonly queue: Array<QueueEntry<T>> = [];
  private active = 0;
  private nextStartAt = 0;
  private cooldownUntil = 0;
  private pumping = false;
  private wakeUp: (() => void) | null = null;

  constructor(options: OutboundLimiterOptions) {
    this.options = {
      requestsPerSecond: Math.max(0.001, options.requestsPerSecond),
      maxConcurrent: Math.max(1, Math.floor(options.maxConcurrent)),
      maxRetries: Math.max(0, Math.floor(options.maxRetries)),
      retryBaseMs: Math.max(0, options.retryBaseMs),
      retryMaxMs: Math.max(0, options.retryMaxMs),
      rateLimitCooldownMs: Math.max(0, options.rateLimitCooldownMs),
      now: options.now ?? Date.now,
      sleep: options.sleep ?? defaultSleep,
      random: options.random ?? Math.random,
    };
    this.nextStartAt = this.options.now();
  }

  run(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      void this.pump();
    });
  }

  noteRateLimit(retryAfterMs?: number): number {
    const requested =
      retryAfterMs && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs
        : this.options.rateLimitCooldownMs;
    const delay = Math.min(requested, this.options.rateLimitCooldownMs);
    this.cooldownUntil = Math.max(this.cooldownUntil, this.options.now() + delay);
    void this.pump();
    return Math.max(0, Math.ceil(this.cooldownUntil - this.options.now()));
  }

  resetForTests(): void {
    this.active = 0;
    this.queue.length = 0;
    this.nextStartAt = this.options.now();
    this.cooldownUntil = 0;
    this.pumping = false;
    this.wakeUp?.();
    this.wakeUp = null;
  }

  updateOptionsForTests(overrides: Partial<OutboundLimiterOptions>): void {
    this.options = { ...this.options, ...overrides };
  }

  retryPolicy(): Pick<
    OutboundLimiterOptions,
    "maxRetries" | "retryBaseMs" | "retryMaxMs" | "random"
  > {
    return {
      maxRetries: this.options.maxRetries,
      retryBaseMs: this.options.retryBaseMs,
      retryMaxMs: this.options.retryMaxMs,
      random: this.options.random,
    };
  }

  sleep(ms: number): Promise<void> {
    return this.options.sleep(Math.max(0, ms));
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;

    try {
      while (this.queue.length > 0) {
        const now = this.options.now();
        const readyAt = Math.max(this.nextStartAt, this.cooldownUntil);
        if (readyAt > now) {
          await this.options.sleep(readyAt - now);
          continue;
        }
        if (this.active >= this.options.maxConcurrent) {
          await new Promise<void>((resolve) => {
            this.wakeUp = resolve;
          });
          continue;
        }

        const entry = this.queue.shift()!;
        this.active++;
        this.nextStartAt = this.options.now() + 1000 / this.options.requestsPerSecond;
        let taskResult: Promise<T>;
        try {
          taskResult = entry.task();
        } catch (error) {
          this.active--;
          entry.reject(error);
          continue;
        }
        void Promise.resolve(taskResult)
          .then(entry.resolve, entry.reject)
          .finally(() => {
            this.active--;
            this.wakeUp?.();
            this.wakeUp = null;
            void this.pump();
          });
      }
    } finally {
      this.pumping = false;
    }
  }
}

export function parseRetryAfterMs(value: string | null, now = Date.now()): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;

  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }

  const timestamp = Date.parse(trimmed);
  if (!Number.isFinite(timestamp)) return null;
  return Math.max(0, timestamp - now);
}

export function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export function retryDelayMs(
  attempt: number,
  options: Pick<OutboundLimiterOptions, "retryBaseMs" | "retryMaxMs" | "random">
): number {
  const exponential = options.retryBaseMs * 2 ** Math.max(0, attempt);
  const capped = Math.min(exponential, options.retryMaxMs);
  return Math.ceil(capped * (0.5 + (options.random?.() ?? Math.random()) * 0.5));
}

/** Fetch one URL with retries. Callers implementing manual redirects call this per hop. */
export async function fetchWithRetry(
  limiter: OutboundLimiter<Response>,
  input: string | URL,
  init: RequestInit,
  fetchImpl: typeof fetch = fetch
): Promise<Response> {
  const policy = limiter.retryPolicy();
  let lastNetworkError: unknown;

  for (let attempt = 0; ; attempt++) {
    try {
      const response = await limiter.run(() => fetchImpl(input, init));

      if (response.status === 429) {
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const waitMs = limiter.noteRateLimit(retryAfterMs ?? undefined);
        await cancelResponseBody(response);

        if (attempt < policy.maxRetries) continue;
        throw new BandcampRateLimitError(waitMs);
      }

      if (response.status !== 429 && isTransientStatus(response.status)) {
        await cancelResponseBody(response);
        if (attempt < policy.maxRetries) {
          await limiter.sleep(retryDelayMs(attempt, policy));
          continue;
        }
        throw new BandcampUpstreamError();
      }

      return response;
    } catch (error) {
      if (error instanceof BandcampRateLimitError || error instanceof BandcampUpstreamError) {
        throw error;
      }
      lastNetworkError = error;
      if (attempt < policy.maxRetries) {
        await limiter.sleep(retryDelayMs(attempt, policy));
        continue;
      }
      throw new BandcampUpstreamError(
        lastNetworkError instanceof Error ? lastNetworkError.message : undefined
      );
    }
  }
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be consumed or locked; there is nothing else to release.
  }
}
