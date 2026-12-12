export interface ApiErrorBody {
  error?: string;
  code?: string;
  source?: "app" | "bandcamp" | string;
  retryAfterSeconds?: number;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly source?: string;
  readonly retryAfterSeconds?: number;

  constructor(status: number, body: ApiErrorBody) {
    super(body.error || `Request failed (HTTP ${status}).`);
    this.name = "ApiError";
    this.status = status;
    this.code = body.code;
    this.source = body.source;
    this.retryAfterSeconds = body.retryAfterSeconds;
  }
}

export class ApiTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(timeoutMs: number) {
    super(
      `The request timed out after ${Math.max(1, Math.ceil(timeoutMs / 1000))}s. Please try again.`
    );
    this.name = "ApiTimeoutError";
    this.timeoutMs = timeoutMs;
  }
}

export interface ApiRetryEvent {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: ApiError | Error;
}

export interface ApiRequestOptions extends RequestInit {
  retries?: number;
  /** Abort the request if a single attempt takes longer than this many ms. */
  timeoutMs?: number;
  onRetry?: (event: ApiRetryEvent) => void;
  sleepFn?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

/** True for fetch/user aborts, so callers can ignore cancelled work silently. */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

interface TimeoutSignal {
  signal: AbortSignal | undefined;
  /** Settles with a rejection when the timeout elapses, even if fetch ignores signals. */
  timeout?: Promise<never>;
  didTimeout: () => boolean;
  cleanup: () => void;
}

/**
 * Builds the signal handed to fetch: a timeout controller that also follows the
 * caller's signal. This lets `apiFetch` distinguish a user/navigation abort
 * from a timeout without replacing either behaviour.
 */
function withTimeoutSignal(
  userSignal: AbortSignal | null | undefined,
  timeoutMs: number | null
): TimeoutSignal {
  if (timeoutMs === null) {
    return {
      signal: userSignal ?? undefined,
      didTimeout: () => false,
      cleanup: () => {},
    };
  }

  const controller = new AbortController();
  let timedOut = false;
  let rejectTimeout: ((reason: unknown) => void) | null = null;
  const timeout = new Promise<never>((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    rejectTimeout?.(new DOMException("The operation timed out.", "AbortError"));
  }, timeoutMs);

  let onUserAbort: (() => void) | null = null;
  if (userSignal) {
    if (userSignal.aborted) {
      controller.abort();
    } else {
      onUserAbort = () => controller.abort();
      userSignal.addEventListener("abort", onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    timeout,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      if (userSignal && onUserAbort) {
        userSignal.removeEventListener("abort", onUserAbort);
      }
    },
  };
}

function sleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("The request was aborted.", "AbortError"));
      return;
    }

    const timer = window.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      window.clearTimeout(timer);
      reject(new DOMException("The request was aborted.", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseJson(text: string): unknown {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

function toApiError(response: Response, body: ApiErrorBody): ApiError {
  return new ApiError(response.status, body);
}

function shouldRetry(error: ApiError): boolean {
  return error.status === 429 || error.status === 408 || error.status >= 500;
}

function retryDelay(error: ApiError, attempt: number): number {
  if (error.retryAfterSeconds && Number.isFinite(error.retryAfterSeconds)) {
    return Math.max(1, Math.ceil(error.retryAfterSeconds)) * 1000;
  }
  const retryAfter = error.status === 429 ? 1000 : 500;
  return Math.min(15_000, retryAfter * 2 ** Math.max(0, attempt));
}

/** Fetch JSON from our own backend with bounded retries and per-attempt timeouts. */
export async function apiFetch<T>(input: string, options: ApiRequestOptions = {}): Promise<T> {
  const { retries = 2, timeoutMs, onRetry, sleepFn = sleep, ...init } = options;
  const maxRetries = Math.max(0, Math.floor(retries));
  const timeout =
    typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : null;

  for (let attempt = 0; ; attempt++) {
    const timeoutSignal = withTimeoutSignal(init.signal, timeout);
    let response: Response;
    let text: string;
    try {
      const request = (async () => {
        const result = await fetch(input, { ...init, signal: timeoutSignal.signal });
        return { response: result, text: await result.text() };
      })();
      const result = timeoutSignal.timeout
        ? await Promise.race([request, timeoutSignal.timeout])
        : await request;
      response = result.response;
      text = result.text;
    } catch (error) {
      const timedOut = timeoutSignal.didTimeout();
      timeoutSignal.cleanup();

      if (timedOut) {
        if (attempt >= maxRetries) throw new ApiTimeoutError(timeout!);
        const delayMs = Math.min(15_000, 500 * 2 ** attempt);
        onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error: asError(error) });
        await sleepFn(delayMs, init.signal);
        continue;
      }

      if (init.signal?.aborted || attempt >= maxRetries) throw error;
      const delayMs = Math.min(15_000, 500 * 2 ** attempt);
      onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error: asError(error) });
      await sleepFn(delayMs, init.signal);
      continue;
    }
    timeoutSignal.cleanup();

    const body = parseJson(text) as T & ApiErrorBody;
    if (!response.ok) {
      const error = toApiError(response, body);
      if (!shouldRetry(error) || attempt >= maxRetries) throw error;
      const delayMs = retryDelay(error, attempt);
      onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error });
      await sleepFn(delayMs, init.signal);
      continue;
    }

    if (body && typeof body === "object" && "error" in body && body.error) {
      throw toApiError(response, body);
    }

    return body;
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function formatApiError(error: unknown): string {
  return error instanceof Error ? error.message : "The request failed. Please try again.";
}
