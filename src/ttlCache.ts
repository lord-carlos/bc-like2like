const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_TTL_MS = 6 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60_000;

export interface TtlLruCacheOptions<V> {
  /** Default time-to-live for entries. */
  ttlMs?: number;
  /** Hard cap on the number of entries. */
  maxEntries?: number;
  /** Hard cap on the total estimated bytes stored. */
  maxBytes?: number;
  /** Rough size estimate; used for byte-based eviction. */
  estimateBytes?: (value: V) => number;
  /** Injectable clock for tests. */
  now?: () => number;
}

export interface TtlLruCacheStats {
  entries: number;
  bytes: number;
  hits: number;
  misses: number;
  evictions: number;
  expirations: number;
  inFlight: number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
  size: number;
}

/**
 * A small TTL + LRU cache with a shared byte budget.
 *
 * - Entries expire after their TTL.
 * - The least-recently-used entries are evicted when the entry or byte cap is
 *   exceeded.
 * - Concurrent getOrLoad() calls for the same key share one in-flight load.
 * - Failed loads are never cached.
 */
export class TtlLruCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>();
  private readonly inFlight = new Map<string, Promise<V>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly estimateBytes: (value: V) => number;
  private readonly now: () => number;

  private totalBytes = 0;
  private hits = 0;
  private misses = 0;
  private evictions = 0;
  private expirations = 0;
  private generation = 0;
  private lastPruneAt = 0;

  constructor(options: TtlLruCacheOptions<V> = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.now = options.now ?? Date.now;
    this.estimateBytes =
      options.estimateBytes ??
      ((value: V) => {
        try {
          return JSON.stringify(value)?.length ?? 0;
        } catch {
          return 0;
        }
      });
  }

  get(key: string): V | null {
    const entry = this.entries.get(key);
    if (!entry) {
      this.misses++;
      return null;
    }

    if (entry.expiresAt <= this.now()) {
      this.remove(key, "ttl");
      this.misses++;
      return null;
    }

    // Refresh LRU position.
    this.entries.delete(key);
    this.entries.set(key, entry);
    this.hits++;
    return entry.value;
  }

  set(key: string, value: V, ttlMs?: number): void {
    const now = this.now();
    const ttl = ttlMs ?? this.ttlMs;

    if (!Number.isFinite(ttl) || ttl <= 0) {
      this.delete(key);
      return;
    }

    const size = Math.max(0, this.estimateBytes(value));
    if (size > this.maxBytes) return;

    const existing = this.entries.get(key);
    if (existing) {
      this.entries.delete(key);
      this.totalBytes -= existing.size;
    }

    this.entries.set(key, {
      value,
      expiresAt: now + ttl,
      size,
    });
    this.totalBytes += size;

    this.pruneExpiredIfDue(now);
    this.evictOverBudget(now);
  }

  delete(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry) return false;
    this.entries.delete(key);
    this.totalBytes -= entry.size;
    if (this.totalBytes < 0) this.totalBytes = 0;
    return true;
  }

  clear(): void {
    this.generation++;
    this.entries.clear();
    this.inFlight.clear();
    this.totalBytes = 0;
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
    this.expirations = 0;
    this.lastPruneAt = 0;
  }

  pruneExpired(now = this.now()): void {
    for (const [key, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.remove(key, "ttl");
      }
    }
    this.lastPruneAt = now;
  }

  getOrLoad(key: string, load: () => Promise<V>, ttlMs?: number): Promise<V> {
    const cached = this.get(key);
    if (cached !== null) return Promise.resolve(cached);

    const pending = this.inFlight.get(key);
    if (pending) return pending;

    const generation = this.generation;
    let promise!: Promise<V>;

    promise = (async () => {
      try {
        const value = await load();
        if (value !== null && value !== undefined && generation === this.generation) {
          this.set(key, value, ttlMs);
        }
        return value;
      } finally {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      }
    })();

    this.inFlight.set(key, promise);
    return promise;
  }

  stats(): TtlLruCacheStats {
    return {
      entries: this.entries.size,
      bytes: this.totalBytes,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      expirations: this.expirations,
      inFlight: this.inFlight.size,
    };
  }

  private pruneExpiredIfDue(now: number): void {
    if (now - this.lastPruneAt < PRUNE_INTERVAL_MS) return;
    this.pruneExpired(now);
  }

  private evictOverBudget(now: number): void {
    while (
      (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) &&
      this.entries.size > 0
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      const entry = this.entries.get(oldestKey);
      this.remove(oldestKey, entry && entry.expiresAt <= now ? "ttl" : "lru");
    }
  }

  private remove(key: string, reason: "ttl" | "lru"): void {
    const entry = this.entries.get(key);
    if (!entry) return;

    this.entries.delete(key);
    this.totalBytes -= entry.size;
    if (this.totalBytes < 0) this.totalBytes = 0;

    if (reason === "ttl") {
      this.expirations++;
    } else {
      this.evictions++;
    }
  }
}
