import { join } from "path";
import {
  MAX_DETAILS_BODY_BYTES,
  MAX_EXPLORE_BODY_BYTES,
  PayloadTooLargeError,
  RequestValidationError,
  readLimitedJsonBody,
  validateDetailsRequest,
  validateExploreRequest,
} from "./apiValidation";
import { parseTrustedProxies, resolveClientIp, type RequestServer } from "./clientIp";
import {
  BandcampRateLimitError,
  BandcampUpstreamError,
  exploreBandcamp,
  fetchBatchReleaseDetails,
  getBandcampOutboundConfig,
  pruneBandcampCaches,
  searchBandcampReleases,
  UserError,
} from "./bandcamp";
import {
  buildMockDetailsResponse,
  buildMockExploreResponse,
  buildMockSearchResults,
  generateMockWavAudio,
} from "./mock";

const cliMockFlag = process.argv.includes("--mock");
const envMockFlag =
  process.env.MOCK_MODE === "true" ||
  process.env.MOCK_MODE === "1" ||
  cliMockFlag;
const cliDevFlag = process.argv.includes("--dev");

const portArgIdx = process.argv.indexOf("--port");
const cliPort =
  portArgIdx !== -1 && process.argv[portArgIdx + 1]
    ? Number(process.argv[portArgIdx + 1])
    : null;

const PORT = cliPort || Number(process.env.PORT || 3000);
const PUBLIC_DIR = join(import.meta.dir, "..", "public");
const MAX_BODY_BYTES = 1_000_000;

// --- Frontend bundle cache (avoid rebuilding on every request in production) ---
let cachedFrontendJs: Promise<string> | null = null;

async function buildFrontendJs(): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(PUBLIC_DIR, "app.ts")],
    target: "browser",
    minify: process.env.NODE_ENV === "production",
  });

  if (!result.success) {
    console.error("Failed to bundle public/app.ts:", result.logs);
    throw new Error("Frontend build failed");
  }

  return await result.outputs[0].text();
}

function getFrontendJs(): Promise<string> {
  if (process.env.NODE_ENV !== "production") {
    return buildFrontendJs();
  }
  if (!cachedFrontendJs) {
    cachedFrontendJs = buildFrontendJs().catch((err) => {
      cachedFrontendJs = null;
      throw err;
    });
  }
  return cachedFrontendJs;
}

// --- Basic in-memory rate limiting ---
function readPositiveIntEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

const RATE_WINDOW_MS = readPositiveIntEnv("API_RATE_LIMIT_WINDOW_MS", 60_000);
const EXPLORE_RATE_LIMIT = readPositiveIntEnv("API_RATE_LIMIT_EXPLORE", 10);
const DETAILS_RATE_LIMIT = readPositiveIntEnv("API_RATE_LIMIT_DETAILS", 120);
const SEARCH_RATE_LIMIT = readPositiveIntEnv("API_RATE_LIMIT_SEARCH", 60);
const MOCK_AUDIO_RATE_LIMIT = readPositiveIntEnv("API_RATE_LIMIT_MOCK_AUDIO", 300);
const APP_JS_RATE_LIMIT = readPositiveIntEnv("API_RATE_LIMIT_APP_JS", 120);
let maxTrackedClients = readPositiveIntEnv("API_RATE_LIMIT_MAX_CLIENTS", 10_000);
const TRUSTED_PROXIES = parseTrustedProxies(process.env.API_TRUSTED_PROXIES);
interface RateBucket {
  count: number;
  resetAt: number;
}
const rateBuckets = new Map<string, RateBucket>();

export type { RequestServer } from "./clientIp";

function pruneRateBuckets(now: number): void {
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt <= now) rateBuckets.delete(key);
  }
}

function makeRoomForRateBucket(now: number): void {
  if (rateBuckets.size < maxTrackedClients) return;
  pruneRateBuckets(now);
  if (rateBuckets.size < maxTrackedClients) return;

  // A flood of distinct identities must not grow the map without bound. Evict
  // the earliest-expiring active bucket; its owner then restarts at count zero.
  let oldestKey: string | null = null;
  let oldestResetAt = Infinity;
  for (const [key, bucket] of rateBuckets) {
    if (bucket.resetAt < oldestResetAt) {
      oldestResetAt = bucket.resetAt;
      oldestKey = key;
    }
  }
  if (oldestKey !== null) rateBuckets.delete(oldestKey);
}

function isRateLimited(
  req: Request,
  server: RequestServer,
  route: string,
  limit: number
): { limited: boolean; retryAfter: number } {
  const now = Date.now();
  const key = `${route}:${resolveClientIp(req, server, TRUSTED_PROXIES)}`;
  let bucket = rateBuckets.get(key);

  if (!bucket || bucket.resetAt <= now) {
    makeRoomForRateBucket(now);
    bucket = { count: 0, resetAt: now + RATE_WINDOW_MS };
    rateBuckets.set(key, bucket);
  }

  // Saturate rejected counts so a sustained attack cannot inflate a bucket.
  bucket.count = Math.min(bucket.count + 1, limit + 1);
  if (bucket.count > limit) {
    return { limited: true, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)) };
  }
  return { limited: false, retryAfter: 0 };
}

interface AdmissionState {
  active: number;
  maxConcurrent: number;
  retryAfterSeconds: number;
}

const admission: AdmissionState = {
  active: 0,
  maxConcurrent: readPositiveIntEnv("API_MAX_CONCURRENT_REQUESTS", 64),
  retryAfterSeconds: readPositiveIntEnv("API_OVERLOAD_RETRY_AFTER_SECONDS", 1),
};

export function getAdmissionStatsForTests(): Readonly<AdmissionState> {
  return { ...admission };
}

export function updateAdmissionOptionsForTests(options: Partial<AdmissionState>): void {
  if (options.maxConcurrent !== undefined) {
    admission.maxConcurrent = Math.max(1, Math.floor(options.maxConcurrent));
  }
  if (options.retryAfterSeconds !== undefined) {
    admission.retryAfterSeconds = Math.max(1, Math.floor(options.retryAfterSeconds));
  }
}

export function resetAdmissionForTests(): void {
  admission.active = 0;
}

function admissionResponse(): Response {
  return jsonResponse(
    {
      error: "Server is busy. Please wait a moment and try again.",
      code: "APP_OVERLOADED",
      source: "app",
      retryAfterSeconds: admission.retryAfterSeconds,
    },
    503,
    { "Retry-After": String(admission.retryAfterSeconds) }
  );
}

// --- Security headers ---
const CSP = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "img-src 'self' data: https:",
  "media-src 'self' blob: data: https:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
].join("; ");

function secure(res: Response): Response {
  res.headers.set("Content-Security-Policy", CSP);
  res.headers.set("X-Content-Type-Options", "nosniff");
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  res.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  res.headers.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  return res;
}

const COMPRESS_MIN_BYTES = 1024;

function makeEtag(content: string | Uint8Array): string {
  const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
  return `"${Bun.hash(bytes).toString(36)}-${bytes.byteLength.toString(36)}"`;
}

function ifNoneMatchSatisfied(req: Request, etag: string): boolean {
  const header = req.headers.get("if-none-match");
  if (!header) return false;
  return header.split(",").some((raw) => {
    const candidate = raw.trim();
    return candidate === "*" || candidate === etag || candidate === `W/${etag}`;
  });
}

function staticResponse(
  req: Request,
  content: string,
  contentType: string
): Response {
  const etag = makeEtag(content);
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    ETag: etag,
  };

  if (ifNoneMatchSatisfied(req, etag)) {
    return new Response(null, { status: 304, headers });
  }

  return new Response(content, { headers });
}

function appendVary(current: string | null, value: string): string {
  const existing = (current || "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  if (!existing.some((part) => part.toLowerCase() === value.toLowerCase())) {
    existing.push(value);
  }
  return existing.join(", ");
}

/**
 * Compress text/JSON responses with gzip when the client advertises support.
 * Traefik handles this in production too, but doing it at the origin keeps
 * direct/local deployments from shipping uncompressed payloads.
 */
async function maybeCompress(req: Request, res: Response): Promise<Response> {
  if (res.status !== 200) return res;
  if (res.headers.has("content-encoding")) return res;

  const acceptEncoding = (req.headers.get("accept-encoding") || "").toLowerCase();
  if (!acceptEncoding.includes("gzip")) return res;

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  if (!/^(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/.test(contentType)) return res;

  const body = new Uint8Array(await res.arrayBuffer());
  const headers = new Headers(res.headers);
  headers.set("Vary", appendVary(res.headers.get("vary"), "Accept-Encoding"));

  if (body.byteLength < COMPRESS_MIN_BYTES) {
    return new Response(body, { status: res.status, headers });
  }

  headers.set("Content-Encoding", "gzip");
  headers.delete("Content-Length");
  return new Response(Bun.gzipSync(body), { status: res.status, headers });
}

function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>
): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

function publicErrorMessage(err: unknown, fallback: string): string {
  if (err instanceof UserError) return err.message;
  console.error(err);
  return fallback;
}

function appRateLimitResponse(message: string, retryAfter: number): Response {
  return jsonResponse(
    {
      error: message,
      code: "APP_RATE_LIMITED",
      source: "app",
      retryAfterSeconds: retryAfter,
    },
    429,
    { "Retry-After": String(retryAfter) }
  );
}

function bandcampErrorResponse(err: unknown, fallback: string): Response {
  if (err instanceof BandcampRateLimitError) {
    const retryAfterSeconds = Math.max(1, Math.ceil(err.retryAfterMs / 1000));
    console.warn(
      `[bandcamp] rate limited retryAfterMs=${err.retryAfterMs} retryAfterSeconds=${retryAfterSeconds}`
    );
    return jsonResponse(
      {
        error: "Bandcamp is limiting requests. Please wait a moment and try again.",
        code: "BANDCAMP_RATE_LIMITED",
        source: "bandcamp",
        retryAfterSeconds,
      },
      429,
      { "Retry-After": String(retryAfterSeconds) }
    );
  }

  if (err instanceof BandcampUpstreamError) {
    console.warn(
      `[bandcamp] upstream unavailable status=${err.status ?? "n/a"} error=${err.message}`
    );
    return jsonResponse(
      {
        error: "Bandcamp is temporarily unavailable. Please try again shortly.",
        code: "BANDCAMP_UNAVAILABLE",
        source: "bandcamp",
      },
      502
    );
  }

  return jsonResponse(
    { error: publicErrorMessage(err, fallback) },
    err instanceof UserError ? 400 : 502
  );
}

function clampNumberParam(
  raw: string | null,
  fallback: number,
  min: number,
  max: number
): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function resetRateLimitsForTests(): void {
  rateBuckets.clear();
}

export function getRateBucketStatsForTests(): {
  size: number;
  maxClients: number;
  buckets: Array<{ count: number; resetAt: number }>;
} {
  return {
    size: rateBuckets.size,
    maxClients: maxTrackedClients,
    buckets: Array.from(rateBuckets.values(), (bucket) => ({ ...bucket })),
  };
}

export function updateRateLimitOptionsForTests(options: { maxClients: number }): void {
  maxTrackedClients = Math.max(1, Math.floor(options.maxClients));
}

function requestErrorResponse(err: unknown): Response | null {
  if (err instanceof PayloadTooLargeError) {
    console.warn(`[api] request rejected: ${err.message}`);
    return jsonResponse(
      { error: err.message, code: "PAYLOAD_TOO_LARGE", source: "app" },
      413
    );
  }
  if (err instanceof RequestValidationError) {
    console.warn(`[api] request rejected: ${err.message}`);
    return jsonResponse({ error: err.message, code: "INVALID_REQUEST", source: "app" }, 400);
  }
  return null;
}

/**
 * A client may opt into mock data per request (?mock=1 or body.mock) only when
 * the server was started with --mock or --dev. Production ignores the flag.
 */
function requestOptsIntoMock(enabled: boolean, url: URL, bodyMock: unknown): boolean {
  return enabled && (bodyMock === true || url.searchParams.get("mock") === "1");
}

async function routeRequest(
  req: Request,
  server: RequestServer,
  mockMode: boolean,
  devMode: boolean
): Promise<Response> {
  const url = new URL(req.url);
  const pathname = url.pathname;
  // Mock data and synthesized audio are developer tooling. Clients may only
  // opt in per request on a dev or mock server, never on a production one.
  const mockRoutesEnabled = mockMode || devMode;

  // 1. Server status / config endpoint
  if (pathname === "/api/config" && req.method === "GET") {
    return jsonResponse({
      defaultMockMode: mockMode,
      // Mock mode always exposes the developer controls, even without --dev,
      // because the controls are how test data is toggled off/on.
      devTools: devMode || mockMode,
    });
  }

  // 2. Main Explore endpoint
  if (pathname === "/api/explore" && req.method === "POST") {
    const limit = isRateLimited(req, server, "explore", EXPLORE_RATE_LIMIT);
    if (limit.limited) {
      return appRateLimitResponse(
        "Too many explore requests. Please wait a minute and try again.",
        limit.retryAfter
      );
    }

    try {
      const body = validateExploreRequest(await readLimitedJsonBody(req, MAX_EXPLORE_BODY_BYTES));
      const useMock = mockMode || requestOptsIntoMock(mockRoutesEnabled, url, body.mock);

      if (useMock) {
        // Small 250ms simulated delay so loading spinner can be seen in UI testing
        await new Promise((r) => setTimeout(r, 250));
        return jsonResponse(buildMockExploreResponse(body));
      }

      const result = await exploreBandcamp(body, { signal: req.signal });
      return jsonResponse(result);
    } catch (err) {
      return requestErrorResponse(err) ?? bandcampErrorResponse(err, "Failed to explore Bandcamp link.");
    }
  }

  // 3. Progressive Details (Tags & Full Album Tracklists) endpoint
  if (pathname === "/api/details" && req.method === "POST") {
    const limit = isRateLimited(req, server, "details", DETAILS_RATE_LIMIT);
    if (limit.limited) {
      return appRateLimitResponse(
        "Too many detail requests. Please wait a minute and try again.",
        limit.retryAfter
      );
    }

    try {
      const body = validateDetailsRequest(await readLimitedJsonBody(req, MAX_DETAILS_BODY_BYTES));
      const useMock = mockMode || requestOptsIntoMock(mockRoutesEnabled, url, body.mock);

      if (useMock) {
        await new Promise((r) => setTimeout(r, 180));
        return jsonResponse(buildMockDetailsResponse(body));
      }

      const result = await fetchBatchReleaseDetails(body, { signal: req.signal });
      return jsonResponse(result);
    } catch (err) {
      return requestErrorResponse(err) ?? bandcampErrorResponse(err, "Failed to fetch release details.");
    }
  }

  // 4. Bandcamp Search helper endpoint
  if (pathname === "/api/search" && req.method === "GET") {
    const limit = isRateLimited(req, server, "search", SEARCH_RATE_LIMIT);
    if (limit.limited) {
      return appRateLimitResponse(
        "Too many search requests. Please slow down.",
        limit.retryAfter
      );
    }

    try {
      const q = (url.searchParams.get("q") || "").slice(0, 100);
      const useMock = mockMode || requestOptsIntoMock(mockRoutesEnabled, url, undefined);

      if (useMock) {
        return jsonResponse({ results: buildMockSearchResults(q), mockMode: true });
      }

      const results = await searchBandcampReleases(q, { signal: req.signal });
      return jsonResponse({ results, mockMode: false });
    } catch (err) {
      if (err instanceof BandcampRateLimitError || err instanceof BandcampUpstreamError) {
        return bandcampErrorResponse(err, "Failed to search Bandcamp.");
      }
      publicErrorMessage(err, "Failed to search Bandcamp.");
      return jsonResponse(
        { results: [], mockMode: false, error: "Failed to search Bandcamp." },
        502
      );
    }
  }

  // 5. Offline Mock WAV Audio generator (supports Range requests for instant +30s/-15s seeking)
  // Unavailable on production servers: falls through to the 404 below.
  if (pathname === "/api/mock-audio" && req.method === "GET" && mockRoutesEnabled) {
    const limit = isRateLimited(req, server, "mock-audio", MOCK_AUDIO_RATE_LIMIT);
    if (limit.limited) {
      return appRateLimitResponse(
        "Too many audio requests. Please wait a moment.",
        limit.retryAfter
      );
    }

    const dur = clampNumberParam(url.searchParams.get("dur"), 45, 10, 120);
    const freq = clampNumberParam(url.searchParams.get("freq"), 130.81, 20, 2000);
    const tempo = clampNumberParam(url.searchParams.get("tempo"), 120, 40, 240);
    const wavBytes = generateMockWavAudio(dur, freq, tempo);
    const total = wavBytes.byteLength;

    const rangeHeader = req.headers.get("range");
    if (rangeHeader) {
      const match = rangeHeader.match(/bytes=(\d+)-(\d*)/);
      if (match) {
        const start = parseInt(match[1], 10);
        const end = match[2] ? Math.min(total - 1, parseInt(match[2], 10)) : total - 1;
        if (start < total && start <= end) {
          const chunk = wavBytes.subarray(start, end + 1);
          return new Response(chunk, {
            status: 206,
            headers: {
              "Content-Type": "audio/wav",
              "Content-Length": String(chunk.byteLength),
              "Content-Range": `bytes ${start}-${end}/${total}`,
              "Accept-Ranges": "bytes",
              "Cache-Control": "public, max-age=3600",
            },
          });
        }
      }
    }

    return new Response(wavBytes, {
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(total),
        "Accept-Ranges": "bytes",
        "Cache-Control": "public, max-age=3600",
      },
    });
  }

  // 6. Frontend Static Assets
  if (pathname === "/app.js") {
    const limit = isRateLimited(req, server, "app-js", APP_JS_RATE_LIMIT);
    if (limit.limited) {
      return appRateLimitResponse(
        "Too many asset requests. Please wait a moment.",
        limit.retryAfter
      );
    }

    const js = await getFrontendJs();
    return staticResponse(req, js, "application/javascript; charset=utf-8");
  }

  if (pathname === "/styles.css") {
    const css = await Bun.file(join(PUBLIC_DIR, "styles.css")).text();
    return staticResponse(req, css, "text/css; charset=utf-8");
  }

  if (pathname === "/icon.svg" || pathname === "/favicon.svg" || pathname === "/favicon.ico") {
    const svg = await Bun.file(join(PUBLIC_DIR, "icon.svg")).text();
    return staticResponse(req, svg, "image/svg+xml; charset=utf-8");
  }

  if (pathname === "/" || pathname === "/index.html") {
    const file = Bun.file(join(PUBLIC_DIR, "index.html"));
    return new Response(file, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-cache",
      },
    });
  }

  return new Response("Not Found", { status: 404 });
}

export async function handleRequest(
  req: Request,
  server: RequestServer,
  mockMode = envMockFlag,
  devMode = cliDevFlag
): Promise<Response> {
  if (admission.active >= admission.maxConcurrent) {
    return maybeCompress(req, admissionResponse());
  }
  admission.active++;
  try {
    return await maybeCompress(req, await routeRequest(req, server, mockMode, devMode));
  } finally {
    admission.active--;
  }
}

export function startServer(port = PORT) {
  const server = Bun.serve({
    port,
    maxRequestBodySize: MAX_BODY_BYTES,
    async fetch(req, srv) {
      try {
        return secure(await handleRequest(req, srv));
      } catch (err) {
        console.error("Unhandled request error:", err);
        return secure(
          new Response("Internal Server Error", {
            status: 500,
            headers: { "Content-Type": "text/plain; charset=utf-8" },
          })
        );
      }
    },
  });

  // Expired entries are ignored on read, but a periodic sweep is needed to
  // actually release their bytes when the cache is idle.
  const pruneTimer = setInterval(() => pruneBandcampCaches(), 60_000);
  (pruneTimer as { unref?: () => void }).unref?.();

  console.log(
    `🎧 BC Like2Like server listening on http://localhost:${server.port} ${
      envMockFlag ? "[MOCK MODE ENABLED - ZERO BANDCAMP CALLS]" : "[LIVE MODE]"
    }`
  );
  console.log(
    `[bandcamp] outbound config ${JSON.stringify(getBandcampOutboundConfig())} ` +
      `identityCookiePresent=${Boolean(process.env.BANDCAMP_IDENTITY?.trim())}`
  );

  // Warm the production bundle in the background so the first visitor does not
  // pay Bun.build latency. Dev mode intentionally rebuilds on every request.
  if (process.env.NODE_ENV === "production") {
    void getFrontendJs().catch((err) => {
      console.warn(
        "Frontend bundle warmup failed; the first /app.js request will retry:",
        err
      );
    });
  }

  return server;
}

if (import.meta.main) {
  startServer();
}
