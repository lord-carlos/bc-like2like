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

export interface ApiRetryEvent {
  attempt: number;
  maxRetries: number;
  delayMs: number;
  error: ApiError | Error;
}

export interface ApiRequestOptions extends RequestInit {
  retries?: number;
  onRetry?: (event: ApiRetryEvent) => void;
  sleepFn?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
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

/** Fetch JSON from our own backend with bounded, user-visible retries. */
export async function apiFetch<T>(input: string, options: ApiRequestOptions = {}): Promise<T> {
  const { retries = 2, onRetry, sleepFn = sleep, ...init } = options;
  const maxRetries = Math.max(0, Math.floor(retries));

  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(input, init);
    } catch (error) {
      if (init.signal?.aborted || attempt >= maxRetries) throw error;
      const delayMs = Math.min(15_000, 500 * 2 ** attempt);
      onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error: asError(error) });
      await sleepFn(delayMs, init.signal);
      continue;
    }

    const text = await response.text();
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
