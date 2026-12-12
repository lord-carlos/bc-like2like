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
const CACHE_VERSION = "v1";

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
    const url = new URL(input.trim());
    url.hash = "";
    return url.toString();
  } catch {
    return input.trim();
  }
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

function isBandcampHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "bandcamp.com" || host.endsWith(".bandcamp.com");
}

/**
 * Validates a user-supplied URL and constrains it to Bandcamp over http(s).
 * This blocks SSRF against localhost, private networks, and file:/data: schemes.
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
      if (
        (next.protocol !== "http:" && next.protocol !== "https:") ||
        !isBandcampHost(next.hostname)
      ) {
        throw new UserError("Bandcamp redirected to an unexpected location.");
      }
      current = next;
      continue;
    }

    return res;
  }

  throw new UserError("Too many redirects while contacting Bandcamp.");
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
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

interface ParsedReleasePage {
  tralbumType: "a" | "t";
  tralbumId: number;
  title: string;
  artist: string;
  artUrl?: string;
  albumUrl?: string | null;
  tags: string[];
  tracks: TrackItem[];
}

export async function parseBandcampReleasePage(inputUrl: string): Promise<ParsedReleasePage> {
  const parsedUrl = validateBandcampUrl(inputUrl);
  const key = cacheKey("page", normalizeUrlForCache(parsedUrl.toString()));

  return bandcampCache.getOrLoad(
    key,
    () => parseBandcampReleasePageUncached(parsedUrl),
    RELEASE_PAGE_CACHE_TTL_MS
  );
}

async function parseBandcampReleasePageUncached(
  parsedUrl: URL
): Promise<ParsedReleasePage> {
  const res = await fetchBandcamp(parsedUrl);

  if (!res.ok) {
    throw new UserError(`Failed to fetch Bandcamp page (HTTP ${res.status}).`);
  }

  const html = await res.text();

  // 1. Parse bc-page-properties or data-tralbum
  const propMatch =
    html.match(/name="bc-page-properties"\s+content="([^"]+)"/i) ||
    html.match(/content="([^"]+)"\s+name="bc-page-properties"/i);

  const tralbumAttrMatch = html.match(/data-tralbum="([^"]+)"/i);

  let tralbumData: any = null;
  if (tralbumAttrMatch) {
    try {
      tralbumData = JSON.parse(decodeHtmlEntities(tralbumAttrMatch[1]));
    } catch {
      // ignore fallback
    }
  }

  let itemType: "a" | "t" | null = null;
  let itemId: number | null = null;

  if (propMatch) {
    try {
      const props = JSON.parse(decodeHtmlEntities(propMatch[1]));
      if (props.item_type === "a" || props.item_type === "t") {
        itemType = props.item_type;
      }
      if (typeof props.item_id === "number") {
        itemId = props.item_id;
      }
    } catch {
      // fallback to tralbumData
    }
  }

  if ((!itemType || !itemId) && tralbumData) {
    itemType = tralbumData.item_type === "track" || tralbumData.item_type === "t" ? "t" : "a";
    itemId = Number(tralbumData.id);
  }

  if (!itemType || !itemId) {
    throw new UserError("Could not detect a Bandcamp track or album on that URL.");
  }

  // 2. Title & Artist
  let title = tralbumData?.current?.title || "";
  let artist = tralbumData?.artist || "";

  if (!title) {
    const ogTitleMatch =
      html.match(/property="og:title"\s+content="([^"]+)"/i) ||
      html.match(/content="([^"]+)"\s+property="og:title"/i);
    if (ogTitleMatch) {
      const fullOg = decodeHtmlEntities(ogTitleMatch[1]);
      const byParts = fullOg.split(/,\s*by\s+/i);
      title = byParts[0] || fullOg;
      if (!artist && byParts[1]) artist = byParts[1];
    }
  }

  // 3. Artwork
  let artUrl: string | undefined;
  if (tralbumData?.art_id) {
    artUrl = `https://f4.bcbits.com/img/a${tralbumData.art_id}_16.jpg`;
  } else {
    const ogImageMatch =
      html.match(/property="og:image"\s+content="([^"]+)"/i) ||
      html.match(/content="([^"]+)"\s+property="og:image"/i);
    if (ogImageMatch) artUrl = decodeHtmlEntities(ogImageMatch[1]);
  }

  // 4. Tags
  const tags: string[] = [];
  const tagSeen = new Set<string>();
  const tagRegex = /<a[^>]+class="[^"]*\btag\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRegex.exec(html)) !== null) {
    const rawTag = decodeHtmlEntities(tagMatch[1].replace(/<[^>]+>/g, "").trim()).toLowerCase();
    if (rawTag && !tagSeen.has(rawTag)) {
      tagSeen.add(rawTag);
      tags.push(rawTag);
    }
  }

  // 5. Tracks from data-tralbum
  const tracks: TrackItem[] = [];
  if (Array.isArray(tralbumData?.trackinfo)) {
    for (let i = 0; i < tralbumData.trackinfo.length; i++) {
      const t = tralbumData.trackinfo[i];
      const streamUrl = t?.file?.["mp3-128"] || "";
      if (!streamUrl) continue;
      tracks.push({
        id: Number(t.track_id || t.id || i + 1),
        title: String(t.title || `Track ${i + 1}`),
        artist: t.artist || artist || null,
        trackNumber: Number(t.track_num || i + 1),
        duration: Number(t.duration || 0),
        streamUrl: streamUrl.startsWith("//") ? `https:${streamUrl}` : streamUrl,
      });
    }
  }

  // 6. Parent album URL if this is a track page
  let albumUrl: string | null = null;
  if (itemType === "t") {
    const albumHrefMatch = html.match(/href="(\/album\/[^"?#]+)"/i);
    if (albumHrefMatch) {
      albumUrl = `${parsedUrl.origin}${albumHrefMatch[1]}`;
    }
  }

  return {
    tralbumType: itemType,
    tralbumId: itemId,
    title: title || "Untitled Release",
    artist: artist || "Unknown Artist",
    artUrl,
    albumUrl,
    tags,
    tracks,
  };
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
  count = 500
): Promise<RawCollector[]> {
  const key = cacheKey(
    "collectors",
    originHost.toLowerCase(),
    tralbumType,
    tralbumId,
    count
  );

  try {
    return await bandcampCache.getOrLoad(
      key,
      async () => {
        const result = await fetchReleaseCollectorsUncached(
          originHost,
          tralbumType,
          tralbumId,
          count
        );
        if (result === null) {
          throw new Error("Failed to fetch Bandcamp collectors");
        }
        return result;
      },
      BANDCAMP_CACHE_TTL_MS
    );
  } catch (error) {
    if (error instanceof BandcampRateLimitError || error instanceof BandcampUpstreamError) {
      throw error;
    }
    return [];
  }
}

async function fetchReleaseCollectorsUncached(
  originHost: string,
  tralbumType: "a" | "t",
  tralbumId: number,
  count = 500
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
  });

  if (!res.ok) return null;
  const data: any = await res.json();
  return Array.isArray(data?.results) ? data.results : [];
}

interface CachedFanCollection {
  count: number;
  data: any;
}

export async function fetchFanCollection(fanId: number, count: number): Promise<any> {
  const key = cacheKey("fan", fanId);
  const cached = bandcampCache.get(key) as CachedFanCollection | null;
  if (cached && cached.count >= count) {
    return sliceFanCollection(cached, count);
  }

  // Serialise depth upgrades for a single fan. Two concurrent searches asking
  // for 15 and 30 items must not both fetch the smaller depth.
  const previous = fanCollectionLocks.get(fanId) ?? Promise.resolve();
  const task = previous
    .catch(() => undefined)
    .then(async () => {
      const current = bandcampCache.get(key) as CachedFanCollection | null;
      if (current && current.count >= count) {
        return sliceFanCollection(current, count);
      }

      const data = await fetchFanCollectionUncached(fanId, count);
      if (!data) return null;

      const entry: CachedFanCollection = { count, data };
      bandcampCache.set(key, entry);
      return sliceFanCollection(entry, count);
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

async function fetchFanCollectionUncached(fanId: number, count: number): Promise<any> {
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
  });

  if (!res.ok) return null;
  return await res.json();
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < items.length) {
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

export async function exploreBandcamp(req: ExploreRequest): Promise<ExploreResponse> {
  const rawUrl = typeof req.url === "string" ? req.url.trim() : "";
  if (!rawUrl) {
    throw new UserError("Please provide a Bandcamp track or album URL.");
  }

  const seedUrl = validateBandcampUrl(rawUrl);
  let activeUrl = seedUrl.toString();
  let releasePage = await parseBandcampReleasePage(activeUrl);
  const host = seedUrl.host;

  let collectors = await fetchReleaseCollectors(
    host,
    releasePage.tralbumType,
    releasePage.tralbumId,
    500
  );
  let usedAlbumFallback = false;

  // If a track has 0 supporters and belongs to an album, automatically try the parent album
  const parentAlbumUrl = releasePage.albumUrl;
  if (collectors.length === 0 && releasePage.tralbumType === "t" && parentAlbumUrl) {
    try {
      const albumPage = await parseBandcampReleasePage(parentAlbumUrl);
      const albumCollectors = await fetchReleaseCollectors(
        new URL(parentAlbumUrl).host,
        albumPage.tralbumType,
        albumPage.tralbumId,
        500
      );
      if (albumCollectors.length > 0) {
        releasePage = albumPage;
        collectors = albumCollectors;
        activeUrl = parentAlbumUrl;
        usedAlbumFallback = true;
      }
    } catch {
      // Keep original result if fallback fails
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
  const fanCollections = await mapWithConcurrency(selectedFans, 8, async (fan) => {
    if (fanRateLimitError) return { fan, data: null };
    try {
      const data = await fetchFanCollection(fan.fan_id, freshnessCount);
      return { fan, data };
    } catch (error) {
      if (error instanceof BandcampRateLimitError) {
        fanRateLimitError ??= error;
      }
      return { fan, data: null };
    }
  });

  if (fanRateLimitError) throw fanRateLimitError;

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
      const rawTracks = tracklists[key] || [];
      const parsedTracks: TrackItem[] = [];
      for (let i = 0; i < rawTracks.length; i++) {
        const rt = rawTracks[i];
        const streamUrl = rt?.file?.["mp3-128"];
        if (!streamUrl) continue;
        parsedTracks.push({
          id: Number(rt.id || tralbumId),
          title: String(rt.title || item.featured_track_title || item.item_title || "Untitled"),
          artist: rt.artist || item.band_name || null,
          trackNumber: Number(rt.track_number || item.featured_track_number || i + 1),
          duration: Number(rt.duration || item.featured_track_duration || 0),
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
  };
}

const RELEASE_KEY_PATTERN = /^[at]\d+$/;

export async function fetchBatchReleaseDetails(req: DetailsRequest): Promise<DetailsResponse> {
  const items = Array.isArray(req.items) ? req.items.slice(0, 20) : [];
  const details: Record<string, ReleaseDetails> = Object.create(null);

  await mapWithConcurrency(items, 8, async (item) => {
    if (!item || typeof item !== "object") return;

    // Never trust a client-supplied cache key: require the canonical "a<id>"/"t<id>"
    // shape and only ever write to the cache under the key derived from the page.
    const requestedKey = typeof item.key === "string" && RELEASE_KEY_PATTERN.test(item.key)
      ? item.key
      : null;
    if (!requestedKey) return;

    const cached = getCachedReleaseDetails(requestedKey);
    if (cached) {
      details[requestedKey] = cached;
      return;
    }

    if (typeof item.itemUrl !== "string" || !item.itemUrl.trim()) {
      details[requestedKey] = { key: requestedKey, tags: [], tracks: [] };
      return;
    }

    try {
      const parsed = await parseBandcampReleasePage(item.itemUrl);
      const derivedKey = `${parsed.tralbumType}${parsed.tralbumId}`;
      const entry: ReleaseDetails = {
        key: derivedKey,
        tags: parsed.tags,
        tracks: parsed.tracks,
        numStreamableTracks: parsed.tracks.length > 0 ? parsed.tracks.length : undefined,
      };
      cacheReleaseDetails(derivedKey, entry);

      // Only answer for the key that actually matches the fetched release, so a
      // crafted key/itemUrl pair cannot poison another release's cached details.
      details[requestedKey] =
        derivedKey === requestedKey ? entry : { key: requestedKey, tags: [], tracks: [] };
    } catch (error) {
      if (error instanceof BandcampRateLimitError || error instanceof BandcampUpstreamError) {
        throw error;
      }
      details[requestedKey] = {
        key: requestedKey,
        tags: [],
        tracks: [],
      };
    }
  });

  return {
    details,
    mockMode: false,
  };
}

export async function searchBandcampReleases(query: string): Promise<SearchResultItem[]> {
  const q = typeof query === "string" ? query.trim().slice(0, 100) : "";
  if (!q) return [];

  const key = cacheKey("search", q.toLowerCase());

  try {
    return await bandcampCache.getOrLoad(
      key,
      async () => {
        const results = await searchBandcampReleasesUncached(q);
        if (results === null) throw new Error("Failed to search Bandcamp");
        return results;
      },
      SEARCH_CACHE_TTL_MS
    );
  } catch (error) {
    if (error instanceof BandcampRateLimitError || error instanceof BandcampUpstreamError) {
      throw error;
    }
    return [];
  }
}

async function searchBandcampReleasesUncached(
  q: string
): Promise<SearchResultItem[] | null> {
  const searchUrl = new URL(`https://bandcamp.com/search?q=${encodeURIComponent(q)}`);
  const res = await fetchBandcamp(searchUrl);
  if (!res.ok) return null;

  const html = await res.text();
  const results: SearchResultItem[] = [];

  const itemRegex = /<li class="searchresult data-search"[\s\S]*?<\/li>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemRegex.exec(html)) !== null && results.length < 8) {
    const block = match[0];
    const typeMatch = block.match(/<div class="itemtype">\s*(ALBUM|TRACK)\s*<\/div>/i);
    if (!typeMatch) continue;
    const type: "a" | "t" = typeMatch[1].toUpperCase() === "ALBUM" ? "a" : "t";

    const headingMatch = block.match(/<div class="heading">\s*<a href="([^"?]+)[^"]*"[^>]*>([\s\S]*?)<\/a>/i);
    if (!headingMatch) continue;

    const url = headingMatch[1].trim();
    const title = decodeHtmlEntities(headingMatch[2].replace(/<[^>]+>/g, "").trim());

    const subheadMatch = block.match(/<div class="subhead">([\s\S]*?)<\/div>/i);
    let artist = "";
    if (subheadMatch) {
      artist = decodeHtmlEntities(
        subheadMatch[1]
          .replace(/<[^>]+>/g, "")
          .replace(/^\s*by\s+/i, "")
          .trim()
      );
    }

    const artMatch = block.match(/<img src="([^"]+)"/i);
    const artUrl = artMatch ? artMatch[1] : "";

    results.push({
      type,
      title,
      artist: artist || "Unknown Artist",
      url,
      artUrl,
      info: type === "a" ? "Album" : "Track",
    });
  }

  return results;
}
