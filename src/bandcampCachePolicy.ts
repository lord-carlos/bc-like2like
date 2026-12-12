const TRACKING_QUERY_PARAMS = new Set([
  "from",
  "from_search",
  "search_terms",
  "tracked_from",
  "utm_campaign",
  "utm_content",
  "utm_medium",
  "utm_name",
  "utm_source",
  "utm_term",
  "ref",
  "referrer",
]);

/** Normalize equivalent Bandcamp URLs without dropping meaningful path/query data. */
export function canonicalizeBandcampUrl(input: string): string {
  const url = new URL(input.trim());
  url.hash = "";
  url.hostname = url.hostname.toLowerCase();
  if (url.protocol === "https:" && url.port === "443") url.port = "";
  if (url.protocol === "http:" && url.port === "80") url.port = "";

  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING_QUERY_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key);
  }
  return url.toString();
}

/** A partial fan response must not claim to satisfy a deeper requested count. */
export function fanCollectionDepth(data: unknown, requestedCount: number): number {
  if (!data || typeof data !== "object") return 0;
  const items = (data as { items?: unknown }).items;
  return Array.isArray(items) ? Math.min(requestedCount, items.length) : 0;
}

/** A short response is exhausted unless the API explicitly says more items exist. */
export function fanCollectionIsComplete(data: unknown, requestedCount: number): boolean {
  if (!data || typeof data !== "object") return false;
  const value = data as { items?: unknown; has_more?: unknown; more?: unknown };
  if (!Array.isArray(value.items) || value.items.length >= requestedCount) return false;
  return value.has_more !== true && value.more !== true;
}

export interface CacheableDetailItem {
  key: string;
  itemUrl: string;
}

/**
 * Deduplicate detail batches by canonical release key. Prefer the first usable
 * URL so aliases cannot schedule duplicate page fetches.
 */
export function dedupeDetailItems<T extends CacheableDetailItem>(items: T[]): T[] {
  const byKey = new Map<string, T>();
  for (const item of items) {
    const existing = byKey.get(item.key);
    if (!existing || (!existing.itemUrl?.trim() && item.itemUrl?.trim())) {
      byKey.set(item.key, item);
    }
  }
  return [...byKey.values()];
}
