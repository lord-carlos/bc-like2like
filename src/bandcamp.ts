import type {
  DetailsRequest,
  DetailsResponse,
  DiscoveredRelease,
  ExploreRequest,
  ExploreResponse,
  ReleaseDetails,
  SearchResultItem,
  SeedInfo,
  SupporterBadge,
  TrackItem,
} from "./types";
import { TtlLruCache } from "./ttlCache";
import {
  BandcampParseError,
  parseBandcampReleaseHtml,
  parseBandcampSearchHtml,
  type ParsedBandcampReleasePage,
} from "./bandcampParser";
import {
  canonicalizeBandcampUrl,
  dedupeDetailItems,
  fanCollectionDepth,
  fanCollectionIsComplete,
} from "./bandcampCachePolicy";
import {
  BandcampRateLimitError,
  BandcampUpstreamError,
  OutboundLimiter,
  fetchWithRetry,
} from "./outboundLimiter";

export { BandcampRateLimitError, BandcampUpstreamError } from "./outboundLimiter";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const MAX_REDIRECTS = 3;

const HOUR_MS = 60 * 60 * 1000;
const CACHE_VERSION = "v2";

export interface BandcampCallOptions {
  signal?: AbortSignal;
}

function readPositiveIntEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

function readPositiveFloatEnv(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function readNonNegativeIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

const outboundLimiter = new OutboundLimiter<Response>({
  requestsPerSecond: readPositiveFloatEnv("BANDCAMP_REQUESTS_PER_SECOND", 5),
  maxConcurrent: readPositiveIntEnv(
    process.env.BANDCAMP_MAX_CONCURRENT_OUTBOUND !== undefined
      ? "BANDCAMP_MAX_CONCURRENT_OUTBOUND"
      : "MAX_CONCURRENT_OUTBOUND",
    24
  ),
  maxRetries: readNonNegativeIntEnv("BANDCAMP_MAX_RETRIES", 4),
  retryBaseMs: readPositiveIntEnv("BANDCAMP_RETRY_BASE_MS", 500),
  retryMaxMs: readPositiveIntEnv("BANDCAMP_RETRY_MAX_MS", 15_000),
  rateLimitCooldownMs: readPositiveIntEnv("BANDCAMP_RATE_LIMIT_COOLDOWN_MS", 30_000),
  maxQueueSize: readPositiveIntEnv("BANDCAMP_MAX_OUTBOUND_QUEUE_SIZE", 128),
  requestTimeoutMs: readPositiveIntEnv("BANDCAMP_REQUEST_TIMEOUT_MS", 15_000),
  retryDeadlineMs: readPositiveIntEnv("BANDCAMP_RETRY_DEADLINE_MS", 60_000),
});

const BANDCAMP_RESPONSE_MAX_BYTES = readPositiveIntEnv(
  "BANDCAMP_RESPONSE_MAX_BYTES",
  8 * 1024 * 1024
);

export function getBandcampOutboundConfig() {
  return outboundLimiter.configSnapshot();
}

export function resetOutboundLimiterForTests(
  overrides: Partial<{
    requestsPerSecond: number;
    maxConcurrent: number;
    maxRetries: number;
    retryBaseMs: number;
    retryMaxMs: number;
    rateLimitCooldownMs: number;
    maxQueueSize: number;
    requestTimeoutMs: number;
    retryDeadlineMs: number;
  }> = {}
): void {
  outboundLimiter.updateOptionsForTests({
    requestsPerSecond: 1000,
    maxRetries: 0,
    retryBaseMs: 0,
    rateLimitCooldownMs: 0,
    maxQueueSize: 128,
    requestTimeoutMs: 15_000,
    retryDeadlineMs: 60_000,
    ...overrides,
  });
  outboundLimiter.resetForTests();
}

const BANDCAMP_CACHE_MAX_BYTES = readPositiveIntEnv(
  "BANDCAMP_CACHE_MAX_BYTES",
  256 * 1024 * 1024
);
const BANDCAMP_CACHE_MAX_ENTRIES = readPositiveIntEnv("BANDCAMP_CACHE_MAX_ENTRIES", 10_000);
const BANDCAMP_CACHE_TTL_MS = readPositiveIntEnv("BANDCAMP_CACHE_TTL_MS", 6 * HOUR_MS);
const RELEASE_PAGE_CACHE_TTL_MS = readPositiveIntEnv(
  "BANDCAMP_PAGE_CACHE_TTL_MS",
  12 * HOUR_MS
);
const SEARCH_CACHE_TTL_MS = readPositiveIntEnv("BANDCAMP_SEARCH_CACHE_TTL_MS", 2 * HOUR_MS);
const CACHE_STALE_TTL_MS = readPositiveIntEnv("BANDCAMP_CACHE_STALE_TTL_MS", HOUR_MS);
const OPERATION_TIMEOUT_MS = readPositiveIntEnv("BANDCAMP_OPERATION_TIMEOUT_MS", 55_000);

/**
 * One shared, byte-capped cache for every low-level Bandcamp call.
 * Keys are namespaced (page/collectors/fan/detail/search) so a single LRU
 * budget covers all of them.
 */
const bandcampCache = new TtlLruCache<any>({
  ttlMs: BANDCAMP_CACHE_TTL_MS,
  maxEntries: BANDCAMP_CACHE_MAX_ENTRIES,
  maxBytes: BANDCAMP_CACHE_MAX_BYTES,
});

const fanCollectionLocks = new Map<number, Promise<unknown>>();

function cacheKey(...parts: Array<string | number>): string {
  return `${CACHE_VERSION}:${parts.join(":")}`;
}

function normalizeUrlForCache(input: string): string {
  try {
    return canonicalizeBandcampUrl(input);
  } catch {
    return input.trim();
  }
}

function operationSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(OPERATION_TIMEOUT_MS);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

export function clearBandcampCaches(): void {
  bandcampCache.clear();
  fanCollectionLocks.clear();
}

export function pruneBandcampCaches(): void {
  bandcampCache.pruneExpired();
}

export function getBandcampCacheStats() {
  return bandcampCache.stats();
}

/** Errors that are safe to show to the end user. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

class BandcampInvalidResponseError extends BandcampUpstreamError {
  constructor(message: string, status?: number) {
    super(message, status);
    this.name = "BandcampInvalidResponseError";
  }
}

function isBandcampHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "bandcamp.com" || host.endsWith(".bandcamp.com");
}

/**
 * Validates a user-supplied URL and upgrades Bandcamp HTTP URLs to HTTPS.
 * Host/protocol/port checks block SSRF and keep credentials off plaintext HTTP.
 */
function validateBandcampUrl(input: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(input.trim());
  } catch {
    throw new UserError("Please enter a valid Bandcamp track or album URL.");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UserError("Only Bandcamp track or album URLs are supported.");
  }
  if (!isBandcampHost(parsed.hostname)) {
    throw new UserError("Please enter a valid Bandcamp track or album URL (bandcamp.com).");
  }
  if (parsed.port && parsed.port !== "80" && parsed.port !== "443") {
    throw new UserError("Please enter a valid Bandcamp track or album URL.");
  }
  if (parsed.username || parsed.password) {
    throw new UserError("Bandcamp URLs must not contain credentials.");
  }
  if (parsed.protocol === "http:") {
    parsed.protocol = "https:";
    parsed.port = "";
  }
  return parsed;
}

function getHeaders(hostname: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,application/json,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    ...extra,
  };
  // Never forward the Bandcamp identity cookie to non-Bandcamp hosts.
  const identity = process.env.BANDCAMP_IDENTITY?.trim();
  if (identity && isBandcampHost(hostname)) {
    headers["Cookie"] = identity.startsWith("identity=") ? identity : `identity=${identity}`;
  }
  return headers;
}

interface SafeFetchOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

/**
 * Fetches a Bandcamp URL, following redirects manually and re-validating each
 * hop so a public Bandcamp URL cannot bounce the request into an internal host.
 */
async function fetchBandcamp(url: URL, opts: SafeFetchOptions = {}): Promise<Response> {
  let current = validateBandcampUrl(url.toString());

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchWithRetry(
      outboundLimiter,
      current.toString(),
      {
        method: opts.method,
        body: opts.body,
        headers: getHeaders(current.hostname, opts.headers),
        redirect: "manual",
      },
      globalThis.fetch,
      {
        signal: opts.signal,
        maxResponseBytes: BANDCAMP_RESPONSE_MAX_BYTES,
      }
    );

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      if (!location) return res;

      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw new UserError("Bandcamp returned an invalid redirect.");
      }
      try {
        current = validateBandcampUrl(next.toString());
      } catch {
        throw new UserError("Bandcamp redirected to an unexpected location.");
      }
      continue;
    }

    if (!res.url) {
      Object.defineProperty(res, "url", { value: current.toString() });
    }
    return res;
  }

  throw new UserError("Too many redirects while contacting Bandcamp.");
}

function detailsCacheKey(key: string): string {
  return cacheKey("details", key);
}

function getCachedReleaseDetails(key: string): ReleaseDetails | null {
  return bandcampCache.get(detailsCacheKey(key));
}

function cacheReleaseDetails(key: string, details: ReleaseDetails) {
  bandcampCache.set(detailsCacheKey(key), details);
}

interface ParsedReleasePage extends ParsedBandcampReleasePage {
  /** Final URL after Bandcamp redirects, used for canonical collector requests. */
  resolvedUrl: string;
}

export async function parseBandcampReleasePage(
  inputUrl: string,
  options: BandcampCallOptions = {}
): Promise<ParsedReleasePage> {
  const parsedUrl = validateBandcampUrl(inputUrl);
  const key = cacheKey("page", normalizeUrlForCache(parsedUrl.toString()));

  return bandcampCache.getOrLoad(
    key,
    () => parseBandcampReleasePageUncached(parsedUrl, options.signal),
    RELEASE_PAGE_CACHE_TTL_MS
  );
}

async function parseBandcampReleasePageUncached(
  parsedUrl: URL,
  signal?: AbortSignal
): Promise<ParsedReleasePage> {
  const res = await fetchBandcamp(parsedUrl, { signal });

  if (!res.ok) {
    throw new BandcampUpstreamError(`Failed to fetch Bandcamp page (HTTP ${res.status}).`, res.status);
  }

  try {
    const parsed = parseBandcampReleaseHtml(await res.text(), res.url || parsedUrl.toString());
    return { ...parsed, resolvedUrl: res.url || parsedUrl.toString() };
  } catch (error) {
    if (error instanceof BandcampParseError) {
      // Keep the parser's detail: it is only server-logged, clients get the generic 502.
      throw new BandcampInvalidResponseError(
        `Bandcamp returned an invalid release page: ${error.message}`,
        res.status
      );
    }
    throw error;
  }
}

interface RawCollector {
  fan_id: number;
  username: string;
  name: string;
  url: string;
  mod_date?: string;
}

export async function fetchReleaseCollectors(
  originHost: string,
  tralbumType: "a" | "t",
  tralbumId: number,
  count = 500,
  options: BandcampCallOptions = {}
): Promise<RawCollector[]> {
  const key = cacheKey(
    "collectors",
    originHost.toLowerCase(),
    tralbumType,
    tralbumId,
    count
  );

  return bandcampCache.getOrLoadStaleWhileRevalidate(
    key,
    async () => {
      const result = await fetchReleaseCollectorsUncached(
        originHost,
        tralbumType,
        tralbumId,
        count,
        options.signal
      );
      if (result === null) throw new BandcampUpstreamError("Failed to fetch Bandcamp collectors.");
      return result;
    },
    BANDCAMP_CACHE_TTL_MS,
    CACHE_STALE_TTL_MS
  );
}

async function fetchReleaseCollectorsUncached(
  originHost: string,
  tralbumType: "a" | "t",
  tralbumId: number,
  count = 500,
  signal?: AbortSignal
): Promise<RawCollector[] | null> {
  const endpoint = new URL(`https://${originHost}/api/tralbumcollectors/2/thumbs`);
  const res = await fetchBandcamp(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      tralbum_type: tralbumType,
      tralbum_id: tralbumId,
      count,
    }),
    signal,
  });

  if (!res.ok) {
    throw new BandcampUpstreamError("Failed to fetch Bandcamp collectors.", res.status);
  }
  const data: any = await res.json();
  if (!Array.isArray(data?.results)) {
    throw new BandcampUpstreamError("Bandcamp returned an invalid collectors response.");
  }
  return data.results;
}

interface CachedFanCollection {
  count: number;
  complete: boolean;
  data: any;
}

function fanCacheSatisfies(entry: CachedFanCollection, count: number): boolean {
  return entry.count >= count || entry.complete;
}

export async function fetchFanCollection(
  fanId: number,
  count: number,
  options: BandcampCallOptions = {}
): Promise<any> {
  const key = cacheKey("fan", fanId);
  const load = async (): Promise<CachedFanCollection> => {
    const data = await fetchFanCollectionUncached(fanId, count, options.signal);
    return {
      count: fanCollectionDepth(data, count),
      complete: fanCollectionIsComplete(data, count),
      data,
    };
  };

  const cached = bandcampCache.get(key) as CachedFanCollection | null;
  if (cached && fanCacheSatisfies(cached, count)) {
    const value = await bandcampCache.getOrLoadStaleWhileRevalidate(
      key,
      load,
      BANDCAMP_CACHE_TTL_MS,
      CACHE_STALE_TTL_MS
    );
    return sliceFanCollection(value, count);
  }

  // Serialise depth upgrades for a single fan. Two concurrent searches asking
  // for 15 and 30 items must not both fetch the smaller depth.
  const previous = fanCollectionLocks.get(fanId) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(async () => {
      const current = bandcampCache.get(key) as CachedFanCollection | null;
      if (current && fanCacheSatisfies(current, count)) {
        const value = await bandcampCache.getOrLoadStaleWhileRevalidate(
          key,
          load,
          BANDCAMP_CACHE_TTL_MS,
          CACHE_STALE_TTL_MS
        );
        return sliceFanCollection(value, count);
      }
      const value = await load();
      bandcampCache.set(key, value, BANDCAMP_CACHE_TTL_MS);
      return sliceFanCollection(value, count);
    });

  fanCollectionLocks.set(fanId, task);
  try {
    return await task;
  } finally {
    if (fanCollectionLocks.get(fanId) === task) {
      fanCollectionLocks.delete(fanId);
    }
  }
}

function sliceFanCollection(entry: CachedFanCollection, count: number): any {
  if (!entry.data || !Array.isArray(entry.data.items)) return entry.data;
  if (entry.data.items.length <= count) return entry.data;
  return { ...entry.data, items: entry.data.items.slice(0, count) };
}

async function fetchFanCollectionUncached(
  fanId: number,
  count: number,
  signal?: AbortSignal
): Promise<any> {
  const endpoint = new URL("https://bandcamp.com/api/fancollection/1/collection_items");
  const res = await fetchBandcamp(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      fan_id: fanId,
      older_than_token: "2145916799::t",
      count,
    }),
    signal,
  });

  if (!res.ok) {
    throw new BandcampUpstreamError("Failed to fetch a Bandcamp fan collection.", res.status);
  }
  const data: any = await res.json();
  if (!data || !Array.isArray(data.items)) {
    throw new BandcampUpstreamError("Bandcamp returned an invalid fan collection response.");
  }
  return data;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
      throwIfAborted(signal);
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function sampleArrayRandomly<T>(arr: T[], maxItems: number): T[] {
  if (arr.length <= maxItems) return [...arr];
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy.slice(0, maxItems);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function finiteNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

export async function exploreBandcamp(
  req: ExploreRequest,
  options: BandcampCallOptions = {}
): Promise<ExploreResponse> {
  return exploreBandcampWithSignal(req, operationSignal(options.signal));
}

async function exploreBandcampWithSignal(
  req: ExploreRequest,
  signal: AbortSignal
): Promise<ExploreResponse> {
  const rawUrl = typeof req.url === "string" ? req.url.trim() : "";
  if (!rawUrl) {
    throw new UserError("Please provide a Bandcamp track or album URL.");
  }

  const seedUrl = validateBandcampUrl(rawUrl);
  let activeUrl = seedUrl.toString();
  let releasePage = await parseBandcampReleasePage(activeUrl, { signal });
  const host = new URL(releasePage.resolvedUrl).host;

  let collectors = await fetchReleaseCollectors(
    host,
    releasePage.tralbumType,
    releasePage.tralbumId,
    500,
    { signal }
  );
  let usedAlbumFallback = false;

  // If a track has 0 supporters and belongs to an album, automatically try the parent album
  const parentAlbumUrl = releasePage.albumUrl;
  if (collectors.length === 0 && releasePage.tralbumType === "t" && parentAlbumUrl) {
    try {
      const albumPage = await parseBandcampReleasePage(parentAlbumUrl, { signal });
      const albumCollectors = await fetchReleaseCollectors(
        new URL(albumPage.resolvedUrl).host,
        albumPage.tralbumType,
        albumPage.tralbumId,
        500,
        { signal }
      );
      if (albumCollectors.length > 0) {
        releasePage = albumPage;
        collectors = albumCollectors;
        activeUrl = parentAlbumUrl;
        usedAlbumFallback = true;
      }
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof BandcampRateLimitError || error instanceof BandcampUpstreamError) {
        throw error;
      }
      // Keep the original track result when optional parent metadata is unusable.
    }
  }

  if (collectors.length === 0) {
    return {
      seed: {
        title: releasePage.title,
        artist: releasePage.artist,
        url: activeUrl,
        artUrl: releasePage.artUrl,
        tralbumType: releasePage.tralbumType,
        tralbumId: releasePage.tralbumId,
        totalSupportersFound: 0,
        sampledSupportersCount: 0,
        usedAlbumFallback,
        tags: releasePage.tags,
      },
      releases: [],
      mockMode: false,
    };
  }

  const desiredFanCount = clampInt(req.fanCount, 15, 1, 120);
  const freshnessCount = clampInt(req.freshnessCount, 30, 5, 250);
  const supporterMode = req.supporterMode === "random" ? "random" : "recent";

  const selectedFans =
    supporterMode === "recent"
      ? collectors.slice(0, desiredFanCount)
      : sampleArrayRandomly(collectors, desiredFanCount);

  let fanRateLimitError: BandcampRateLimitError | null = null;
  const fanErrors: unknown[] = [];
  const fanCollections = await mapWithConcurrency(selectedFans, 8, async (fan) => {
    throwIfAborted(signal);
    if (fanRateLimitError) return { fan, data: null };
    try {
      const data = await fetchFanCollection(fan.fan_id, freshnessCount, { signal });
      return { fan, data };
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof BandcampRateLimitError) {
        fanRateLimitError ??= error;
      } else {
        fanErrors.push(error);
      }
      return { fan, data: null };
    }
  }, signal);

  if (fanRateLimitError) throw fanRateLimitError;
  throwIfAborted(signal);
  if (fanErrors.length === selectedFans.length && fanErrors.length > 0) throw fanErrors[0];

  const releaseMap = new Map<string, DiscoveredRelease>();
  const seedId = releasePage.tralbumId;

  for (const { fan, data } of fanCollections) {
    if (!data || !Array.isArray(data.items)) continue;
    const tracklists: Record<string, any[]> = data.tracklists || {};

    const fanBadge: SupporterBadge = {
      fanId: fan.fan_id,
      username: fan.username || `fan_${fan.fan_id}`,
      name: fan.name || fan.username || "Supporter",
      url: fan.url || `https://bandcamp.com/${fan.username || ""}`,
    };

    for (const item of data.items) {
      const tralbumId = Number(item.tralbum_id || item.item_id);
      if (!tralbumId || tralbumId === seedId) continue;
      if (item.is_subscriber_only || Number(item.num_streamable_tracks) === 0) continue;

      const tralbumType: "a" | "t" = item.tralbum_type === "t" || item.item_type === "track" ? "t" : "a";
      const key = `${tralbumType}${tralbumId}`;

      // Parse tracks from collection response's `tracklists` dictionary
      const rawTracks = Array.isArray(tracklists[key]) ? tracklists[key].slice(0, 500) : [];
      const parsedTracks: TrackItem[] = [];
      for (let i = 0; i < rawTracks.length; i++) {
        const rt = rawTracks[i];
        const streamUrl = rt?.file?.["mp3-128"];
        if (!streamUrl) continue;
        parsedTracks.push({
          id: finiteNumber(rt.id, tralbumId),
          title: String(rt.title || item.featured_track_title || item.item_title || "Untitled"),
          artist: rt.artist || item.band_name || null,
          trackNumber: finiteNumber(rt.track_number || item.featured_track_number, i + 1),
          duration: finiteNumber(rt.duration || item.featured_track_duration, 0),
          streamUrl,
        });
      }

      // Skip releases without any streamable audio URL
      if (parsedTracks.length === 0) continue;

      const purchasedStr = item.purchased || item.added || item.updated || "";
      const purchasedTs = purchasedStr ? Date.parse(purchasedStr) || 0 : 0;

      const existing = releaseMap.get(key);
      if (existing) {
        if (!existing.sharedSupporters.some((s) => s.fanId === fanBadge.fanId)) {
          existing.sharedSupporters.push(fanBadge);
          existing.sharedSupportersCount = existing.sharedSupporters.length;
        }
        if (purchasedTs > existing.latestPurchaseTimestamp) {
          existing.latestPurchaseTimestamp = purchasedTs;
          existing.latestPurchaseDate = purchasedTs
            ? new Date(purchasedTs).toISOString().slice(0, 10)
            : existing.latestPurchaseDate;
        }
      } else {
        const cached = getCachedReleaseDetails(key);
        const artUrl =
          item.item_art?.url ||
          item.item_art_url ||
          (item.item_art_id ? `https://f4.bcbits.com/img/a${item.item_art_id}_9.jpg` : "");
        const thumbUrl =
          item.item_art?.thumb_url ||
          (item.item_art_id ? `https://f4.bcbits.com/img/a${item.item_art_id}_3.jpg` : artUrl);

        releaseMap.set(key, {
          key,
          tralbumId,
          tralbumType,
          itemType: tralbumType === "a" ? "album" : "track",
          title: String(item.item_title || "Untitled"),
          artist: String(item.band_name || "Unknown Artist"),
          bandUrl: String(item.band_url || ""),
          label: item.label ? String(item.label) : null,
          itemUrl: String(item.item_url || ""),
          artUrl,
          thumbUrl,
          numStreamableTracks: cached?.numStreamableTracks || Number(item.num_streamable_tracks || 1),
          alsoCollectedCount: Number(item.also_collected_count || 0),
          sharedSupportersCount: 1,
          sharedSupporters: [fanBadge],
          latestPurchaseTimestamp: purchasedTs,
          latestPurchaseDate: purchasedTs ? new Date(purchasedTs).toISOString().slice(0, 10) : "",
          featuredTrack: parsedTracks[0],
          tracks: cached && cached.tracks.length > 0 ? cached.tracks : parsedTracks,
          tags: cached ? cached.tags : [],
          detailsLoaded: Boolean(cached),
        });
      }
    }
  }

  let releases = Array.from(releaseMap.values());
  const sortOrder = req.sortOrder || "most_shared";

  if (sortOrder === "most_shared") {
    releases.sort(
      (a, b) =>
        b.sharedSupportersCount - a.sharedSupportersCount ||
        b.alsoCollectedCount - a.alsoCollectedCount ||
        b.latestPurchaseTimestamp - a.latestPurchaseTimestamp
    );
  } else if (sortOrder === "newest") {
    releases.sort(
      (a, b) =>
        b.latestPurchaseTimestamp - a.latestPurchaseTimestamp ||
        b.sharedSupportersCount - a.sharedSupportersCount
    );
  } else if (sortOrder === "random") {
    releases = sampleArrayRandomly(releases, releases.length);
  }

  // Cap results at requested maxResults (default 80)
  const maxResults = clampInt(req.maxResults, 80, 10, 300);
  releases = releases.slice(0, maxResults);

  const seed: SeedInfo = {
    title: releasePage.title,
    artist: releasePage.artist,
    url: activeUrl,
    artUrl: releasePage.artUrl,
    tralbumType: releasePage.tralbumType,
    tralbumId: releasePage.tralbumId,
    totalSupportersFound: collectors.length,
    sampledSupportersCount: selectedFans.length,
    usedAlbumFallback,
    tags: releasePage.tags,
  };

  return {
    seed,
    releases,
    mockMode: false,
    ...(fanErrors.length > 0
      ? { warnings: [`${fanErrors.length} fan collection(s) could not be loaded.`] }
      : {}),
  };
}

const RELEASE_KEY_PATTERN = /^[at]\d+$/;

export async function fetchBatchReleaseDetails(
  req: DetailsRequest,
  options: BandcampCallOptions = {}
): Promise<DetailsResponse> {
  const items = dedupeDetailItems(
    (Array.isArray(req.items) ? req.items : []).filter(
      (item): item is { key: string; itemUrl: string } =>
        Boolean(item) && typeof item === "object" && RELEASE_KEY_PATTERN.test(item.key)
    )
  ).slice(0, 20);
  const details: Record<string, ReleaseDetails> = Object.create(null);
  const signal = operationSignal(options.signal);

  await mapWithConcurrency(items, 8, async (item) => {
    throwIfAborted(signal);
    const requestedKey = item.key;

    const cached = getCachedReleaseDetails(requestedKey);
    if (cached) {
      details[requestedKey] = cached;
      return;
    }

    if (typeof item.itemUrl !== "string" || !item.itemUrl.trim()) return;

    try {
      const parsed = await parseBandcampReleasePage(item.itemUrl, { signal });
      const derivedKey = `${parsed.tralbumType}${parsed.tralbumId}`;
      if (derivedKey !== requestedKey) return;

      const entry: ReleaseDetails = {
        key: derivedKey,
        tags: parsed.tags,
        tracks: parsed.tracks,
        numStreamableTracks: parsed.tracks.length > 0 ? parsed.tracks.length : undefined,
      };
      cacheReleaseDetails(derivedKey, entry);
      details[requestedKey] = entry;
    } catch (error) {
      throwIfAborted(signal);
      if (error instanceof BandcampInvalidResponseError || error instanceof UserError) return;
      throw error;
    }
  }, signal);

  return {
    details,
    mockMode: false,
  };
}

export async function searchBandcampReleases(
  query: string,
  options: BandcampCallOptions = {}
): Promise<SearchResultItem[]> {
  const q = typeof query === "string" ? query.trim().slice(0, 100) : "";
  if (!q) return [];

  const key = cacheKey("search", q.toLowerCase());
  return bandcampCache.getOrLoadStaleWhileRevalidate(
    key,
    () => searchBandcampReleasesUncached(q, options.signal),
    SEARCH_CACHE_TTL_MS,
    Math.min(CACHE_STALE_TTL_MS, 15 * 60_000)
  );
}

async function searchBandcampReleasesUncached(
  q: string,
  signal?: AbortSignal
): Promise<SearchResultItem[]> {
  const searchUrl = new URL(`https://bandcamp.com/search?q=${encodeURIComponent(q)}`);
  const res = await fetchBandcamp(searchUrl, { signal });
  if (!res.ok) throw new BandcampUpstreamError("Failed to search Bandcamp.", res.status);

  try {
    return parseBandcampSearchHtml(await res.text()).slice(0, 8);
  } catch (error) {
    if (error instanceof BandcampParseError) {
      throw new BandcampInvalidResponseError(
        `Bandcamp returned an invalid search page: ${error.message}`,
        res.status
      );
    }
    throw error;
  }
}
