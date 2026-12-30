export const DEFAULT_MAX_QUEUE_SIZE = 128;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_RETRY_DEADLINE_MS = 60_000;

export interface OutboundLimiterOptions {
  requestsPerSecond: number;
  maxConcurrent: number;
  maxRetries: number;
  retryBaseMs: number;
  retryMaxMs: number;
  rateLimitCooldownMs: number;
  /** Maximum number of callers waiting for a slot (does not include active calls). */
  maxQueueSize?: number;
  /** Maximum time for one attempt, including response body consumption. */
  requestTimeoutMs?: number;
  /** Maximum wall-clock time for a complete fetchWithRetry operation. */
  retryDeadlineMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface OutboundRunOptions {
  signal?: AbortSignal;
  /** Overrides the limiter's per-attempt timeout for this call. */
  timeoutMs?: number;
}

export interface FetchWithRetryOptions {
  /** Caller cancellation, suitable for forwarding an inbound request's signal. */
  signal?: AbortSignal;
  /** Overrides the limiter's per-attempt timeout, including body reads. */
  timeoutMs?: number;
  /** Overrides the limiter's overall retry deadline. */
  deadlineMs?: number;
  /** When set, buffer the complete response inside the concurrency slot. */
  maxResponseBytes?: number;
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
  constructor(
    message = "Bandcamp is temporarily unavailable.",
    /** Upstream HTTP status, when the failure came from a Bandcamp response. */
    readonly status?: number
  ) {
    super(message);
    this.name = "BandcampUpstreamError";
  }
}

export class BandcampResponseTooLargeError extends BandcampUpstreamError {
  constructor(readonly maxBytes: number) {
    super(`Bandcamp response exceeded the ${maxBytes} byte limit.`);
    this.name = "BandcampResponseTooLargeError";
  }
}

export class OutboundQueueFullError extends BandcampUpstreamError {
  constructor(readonly maxQueueSize: number) {
    super("Bandcamp is busy. Please try again shortly.");
    this.name = "OutboundQueueFullError";
  }
}

export class OutboundTimeoutError extends BandcampUpstreamError {
  constructor(readonly timeoutMs: number) {
    super(`Bandcamp request timed out after ${timeoutMs} ms.`);
    this.name = "OutboundTimeoutError";
  }
}

interface QueueEntry<T> {
  task: (signal: AbortSignal) => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timeoutMs: number;
}

type ResolvedOptions = Required<Omit<OutboundLimiterOptions, "maxQueueSize" | "requestTimeoutMs" | "retryDeadlineMs">> & {
  maxQueueSize: number;
  requestTimeoutMs: number;
  retryDeadlineMs: number;
};

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortReason(signal));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(abortReason(signal!));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortReason(signal);
}

function resolveOptions(options: OutboundLimiterOptions): ResolvedOptions {
  return {
    requestsPerSecond: Math.max(0.001, options.requestsPerSecond),
    maxConcurrent: Math.max(1, Math.floor(options.maxConcurrent)),
    maxRetries: Math.max(0, Math.floor(options.maxRetries)),
    retryBaseMs: Math.max(0, options.retryBaseMs),
    retryMaxMs: Math.max(0, options.retryMaxMs),
    rateLimitCooldownMs: Math.max(0, options.rateLimitCooldownMs),
    maxQueueSize: Math.max(1, Math.floor(options.maxQueueSize ?? DEFAULT_MAX_QUEUE_SIZE)),
    requestTimeoutMs: Math.max(1, options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    retryDeadlineMs: Math.max(1, options.retryDeadlineMs ?? DEFAULT_RETRY_DEADLINE_MS),
    now: options.now ?? Date.now,
    sleep: options.sleep ?? defaultSleep,
    random: options.random ?? Math.random,
  };
}

/**
 * Process-wide paced concurrency limiter. Waiting requests do not occupy a
 * concurrency slot, and a Bandcamp 429 cooldown pauses every worker together.
 */
export class OutboundLimiter<T = unknown> {
  private options: ResolvedOptions;
  private readonly queue: Array<QueueEntry<T>> = [];
  private active = 0;
  private nextStartAt = 0;
  private cooldownUntil = 0;
  private pumping = false;
  private wakeUp: (() => void) | null = null;

  constructor(options: OutboundLimiterOptions) {
    this.options = resolveOptions(options);
    this.nextStartAt = this.options.now();
  }

  run(task: (signal: AbortSignal) => Promise<T>, options: OutboundRunOptions = {}): Promise<T> {
    const signal = options.signal;
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.queue.length >= this.options.maxQueueSize) {
      return Promise.reject(new OutboundQueueFullError(this.options.maxQueueSize));
    }

    return new Promise<T>((resolve, reject) => {
      const entry: QueueEntry<T> = {
        task,
        resolve,
        reject,
        signal,
        timeoutMs: Math.max(1, options.timeoutMs ?? this.options.requestTimeoutMs),
      };
      entry.onAbort = () => {
        const index = this.queue.indexOf(entry);
        if (index !== -1) this.queue.splice(index, 1);
        reject(abortReason(signal!));
      };
      signal?.addEventListener("abort", entry.onAbort, { once: true });
      this.queue.push(entry);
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
    const error = new Error("Outbound limiter was reset.");
    for (const entry of this.queue.splice(0)) {
      if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
      entry.reject(error);
    }
    this.active = 0;
    this.nextStartAt = this.options.now();
    this.cooldownUntil = 0;
    this.pumping = false;
    this.wakeUp?.();
    this.wakeUp = null;
  }

  updateOptionsForTests(overrides: Partial<OutboundLimiterOptions>): void {
    this.options = resolveOptions({ ...this.options, ...overrides });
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

  lifecyclePolicy(): Pick<OutboundLimiterOptions, "requestTimeoutMs" | "retryDeadlineMs"> {
    return {
      requestTimeoutMs: this.options.requestTimeoutMs,
      retryDeadlineMs: this.options.retryDeadlineMs,
    };
  }

  configSnapshot(): Pick<
    OutboundLimiterOptions,
    | "requestsPerSecond"
    | "maxConcurrent"
    | "maxRetries"
    | "retryBaseMs"
    | "retryMaxMs"
    | "rateLimitCooldownMs"
    | "maxQueueSize"
    | "requestTimeoutMs"
    | "retryDeadlineMs"
  > {
    return {
      requestsPerSecond: this.options.requestsPerSecond,
      maxConcurrent: this.options.maxConcurrent,
      maxRetries: this.options.maxRetries,
      retryBaseMs: this.options.retryBaseMs,
      retryMaxMs: this.options.retryMaxMs,
      rateLimitCooldownMs: this.options.rateLimitCooldownMs,
      maxQueueSize: this.options.maxQueueSize,
      requestTimeoutMs: this.options.requestTimeoutMs,
      retryDeadlineMs: this.options.retryDeadlineMs,
    };
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal);
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(abortReason(signal!));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.options.sleep(Math.max(0, ms), signal).then(resolve, reject).finally(() => {
        signal?.removeEventListener("abort", onAbort);
      });
    });
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;

    try {
      while (this.queue.length > 0) {
        // Remove callers canceled while waiting for pacing/cooldown/capacity.
        for (let i = this.queue.length - 1; i >= 0; i--) {
          const queued = this.queue[i];
          if (queued.signal?.aborted) {
            this.queue.splice(i, 1);
            if (queued.onAbort) queued.signal.removeEventListener("abort", queued.onAbort);
            queued.reject(abortReason(queued.signal));
          }
        }
        if (this.queue.length === 0) break;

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
        if (entry.signal && entry.onAbort) entry.signal.removeEventListener("abort", entry.onAbort);
        if (entry.signal?.aborted) {
          entry.reject(abortReason(entry.signal));
          continue;
        }

        this.active++;
        this.nextStartAt = this.options.now() + 1000 / this.options.requestsPerSecond;
        void this.execute(entry);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async execute(entry: QueueEntry<T>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    let onAbort: (() => void) | undefined;
    let taskPromise!: Promise<T>;
    const controller = new AbortController();
    const signal = controller.signal;
    if (entry.signal?.aborted) controller.abort(abortReason(entry.signal));
    try {
      try {
        taskPromise = Promise.resolve(entry.task(signal));
      } catch (error) {
        taskPromise = Promise.reject(error);
      }
      const guarded = new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => controller.abort(new OutboundTimeoutError(entry.timeoutMs)), entry.timeoutMs);
        if (entry.signal) {
          onCallerAbort = () => controller.abort(abortReason(entry.signal!));
          entry.signal.addEventListener("abort", onCallerAbort, { once: true });
        }
        onAbort = () => reject(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        taskPromise.then(resolve, reject);
      });
      entry.resolve(await guarded);
    } catch (error) {
      entry.reject(error);
    } finally {
      if (timer) clearTimeout(timer);
      if (entry.signal && onCallerAbort) entry.signal.removeEventListener("abort", onCallerAbort);
      if (onAbort) signal.removeEventListener("abort", onAbort);
      // Even when the caller has aborted, retain the slot until the underlying
      // task settles so an uncooperative fetch cannot inflate concurrency.
      await taskPromise.catch(() => {});
      this.active--;
      this.wakeUp?.();
      this.wakeUp = null;
      void this.pump();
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
  fetchImpl: typeof fetch = fetch,
  options: FetchWithRetryOptions = {}
): Promise<Response> {
  const policy = limiter.retryPolicy();
  const lifecycle = limiter.lifecyclePolicy();
  const timeoutMs = Math.max(1, options.timeoutMs ?? lifecycle.requestTimeoutMs!);
  const deadlineMs = Math.max(1, options.deadlineMs ?? lifecycle.retryDeadlineMs!);
  const startedAt = Date.now();
  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => {
    deadline.abort(new BandcampUpstreamError("Bandcamp request deadline exceeded."));
  }, deadlineMs);
  const onCallerAbort = () => deadline.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  if (options.signal?.aborted) onCallerAbort();

  const remainingMs = () => Math.max(0, deadlineMs - (Date.now() - startedAt));
  const checkDeadline = () => {
    throwIfAborted(options.signal);
    if (deadline.signal.aborted || remainingMs() <= 0) throw abortReason(deadline.signal);
  };

  try {
    let lastNetworkError: unknown;
    for (let attempt = 0; ; attempt++) {
      checkDeadline();
      const attemptStartedAt = Date.now();
      try {
        const response = await limiter.run(
          async (attemptSignal) => {
            const response = await fetchImpl(input, { ...init, signal: attemptSignal });
            if (response.status === 429) {
              await cancelResponseBody(response);
              return new Response(null, {
                status: response.status,
                statusText: response.statusText,
                headers: response.headers,
              });
            }
            return await bufferResponse(response, attemptSignal, options.maxResponseBytes);
          },
          { signal: deadline.signal, timeoutMs }
        );
        checkDeadline();

        if (response.status === 429) {
          const retryAfterHeader = response.headers.get("retry-after");
          const retryAfterMs = parseRetryAfterMs(retryAfterHeader);
          const waitMs = limiter.noteRateLimit(retryAfterMs ?? undefined);
          console.warn(
            `[bandcamp] upstream 429 ${upstreamLogTarget(input)} attempt=${attempt + 1} ` +
              `retryAfterHeader=${retryAfterHeader ?? "none"} waitMs=${waitMs} ` +
              `durationMs=${Date.now() - attemptStartedAt}`
          );
          if (attempt < policy.maxRetries) {
            await waitBeforeRetry(waitMs);
            continue;
          }
          throw new BandcampRateLimitError(waitMs);
        }

        if (isTransientStatus(response.status)) {
          const willRetry = attempt < policy.maxRetries;
          console.warn(
            `[bandcamp] upstream ${response.status} ${upstreamLogTarget(input)} attempt=${attempt + 1} ` +
              `willRetry=${willRetry} durationMs=${Date.now() - attemptStartedAt}`
          );
          if (willRetry) {
            await waitBeforeRetry(retryDelayMs(attempt, policy));
            continue;
          }
          throw new BandcampUpstreamError("Bandcamp is temporarily unavailable.", response.status);
        }

        return response;
      } catch (error) {
        const isRetryableFailure =
          !(error instanceof BandcampRateLimitError) &&
          !(error instanceof BandcampUpstreamError && !(error instanceof OutboundTimeoutError)) &&
          !(error instanceof BandcampResponseTooLargeError) &&
          !isAbortError(error);
        if (isRetryableFailure) {
          console.warn(
            `[bandcamp] upstream error ${upstreamLogTarget(input)} attempt=${attempt + 1} ` +
              `error=${error instanceof Error ? `${error.name}: ${error.message}` : String(error)} ` +
              `durationMs=${Date.now() - attemptStartedAt}`
          );
        }
        checkDeadline();
        if (!isRetryableFailure) {
          throw error;
        }
        lastNetworkError = error;
        if (attempt < policy.maxRetries) {
          await waitBeforeRetry(retryDelayMs(attempt, policy));
          continue;
        }
        if (lastNetworkError instanceof OutboundTimeoutError) throw lastNetworkError;
        throw new BandcampUpstreamError(
          lastNetworkError instanceof Error ? lastNetworkError.message : undefined
        );
      }
    }

    async function waitBeforeRetry(delayMs: number): Promise<void> {
      checkDeadline();
      const remaining = remainingMs();
      if (remaining <= 0) checkDeadline();
      await limiter.sleep(Math.min(delayMs, remaining), deadline.signal);
      checkDeadline();
    }
  } finally {
    clearTimeout(deadlineTimer);
    options.signal?.removeEventListener("abort", onCallerAbort);
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/** Log-safe target: host + path only, never query strings or credentials. */
function upstreamLogTarget(input: string | URL): string {
  try {
    const url = new URL(input.toString());
    return `host=${url.host} path=${url.pathname}`;
  } catch {
    return "host=unknown path=unknown";
  }
}

async function bufferResponse(
  response: Response,
  signal: AbortSignal,
  maxResponseBytes?: number
): Promise<Response> {
  if (signal.aborted) {
    await cancelResponseBody(response);
    throw abortReason(signal);
  }
  if (!response.body) return cloneResponse(response, new Uint8Array());

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let complete = false;
  try {
    while (true) {
      throwIfAborted(signal);
      const { done, value } = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        const onAbort = () => reject(abortReason(signal));
        signal.addEventListener("abort", onAbort, { once: true });
        reader.read().then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
      });
      if (done) {
        complete = true;
        break;
      }
      total += value.byteLength;
      if (maxResponseBytes !== undefined && total > maxResponseBytes) {
        throw new BandcampResponseTooLargeError(maxResponseBytes);
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return cloneResponse(response, bytes);
  } finally {
    if (!complete) {
      void reader.cancel().catch(() => {});
    }
  }
}

function cloneResponse(response: Response, bytes: Uint8Array): Response {
  const hasBody = response.status !== 204 && response.status !== 205 && response.status !== 304;
  const cloned = new Response(hasBody ? bytes.slice().buffer : null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
  // Response.url is read-only in the constructor but useful to callers that
  // inspect the final manually-followed URL.
  Object.defineProperty(cloned, "url", { value: response.url, configurable: true });
  return cloned;
}

async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // The body may already be consumed or locked; there is nothing else to release.
  }
}
