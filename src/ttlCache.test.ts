import { describe, expect, test } from "bun:test";
import { TtlLruCache, type TtlLruCacheOptions } from "./ttlCache";

function makeCache(options: Partial<TtlLruCacheOptions<string>> = {}) {
  let now = 1_000;
  const cache = new TtlLruCache<string>({
    ttlMs: 60_000,
    maxEntries: 10,
    maxBytes: 1_000,
    estimateBytes: (value) => value.length,
    now: () => now,
    ...options,
  });

  return {
    cache,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("TtlLruCache", () => {
  test("stores and returns values", () => {
    const { cache } = makeCache();
    cache.set("a", "alpha");

    expect(cache.get("a")).toBe("alpha");
    expect(cache.get("missing")).toBeNull();
    expect(cache.stats()).toMatchObject({ entries: 1, hits: 1, misses: 1 });
  });

  test("expires entries after their TTL", () => {
    const { cache, advance } = makeCache({ ttlMs: 1_000 });
    cache.set("a", "alpha");

    advance(999);
    expect(cache.get("a")).toBe("alpha");

    advance(2);
    expect(cache.get("a")).toBeNull();
    expect(cache.stats()).toMatchObject({ entries: 0, expirations: 1 });
  });

  test("supports a per-entry TTL override", () => {
    const { cache, advance } = makeCache({ ttlMs: 10_000 });
    cache.set("short", "s", 500);
    cache.set("long", "l");

    advance(600);
    expect(cache.get("short")).toBeNull();
    expect(cache.get("long")).toBe("l");
  });

  test("evicts the least recently used entry when maxEntries is exceeded", () => {
    const { cache } = makeCache({ maxEntries: 2 });
    cache.set("a", "aaaa");
    cache.set("b", "bbbb");

    // Touch "a" so "b" becomes the oldest.
    expect(cache.get("a")).toBe("aaaa");
    cache.set("c", "cccc");

    expect(cache.get("a")).toBe("aaaa");
    expect(cache.get("b")).toBeNull();
    expect(cache.get("c")).toBe("cccc");
    expect(cache.stats()).toMatchObject({ entries: 2, evictions: 1 });
  });

  test("evicts by the byte budget", () => {
    const { cache } = makeCache({ maxBytes: 12, maxEntries: 100 });
    cache.set("a", "aaaa");
    cache.set("b", "bbbb");
    cache.set("c", "cccc");
    cache.set("d", "dddd");

    expect(cache.stats().bytes).toBe(12);
    expect(cache.get("a")).toBeNull();
    expect(cache.get("b")).toBe("bbbb");
    expect(cache.get("c")).toBe("cccc");
    expect(cache.get("d")).toBe("dddd");
  });

  test("does not cache a value larger than the whole budget", () => {
    const { cache } = makeCache({ maxBytes: 5 });
    cache.set("big", "123456");

    expect(cache.get("big")).toBeNull();
    expect(cache.stats().entries).toBe(0);
  });

  test("prunes expired entries and frees their bytes", () => {
    const { cache, advance } = makeCache({ ttlMs: 1_000 });
    cache.set("a", "aaaa");
    cache.set("b", "bbbb");

    advance(1_001);
    cache.pruneExpired();

    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0, expirations: 2 });
  });

  test("deduplicates concurrent loads for the same key", async () => {
    const { cache } = makeCache();
    let loads = 0;

    const load = async () => {
      loads++;
      await Promise.resolve();
      return "loaded";
    };

    const [first, second] = await Promise.all([
      cache.getOrLoad("key", load),
      cache.getOrLoad("key", load),
    ]);

    expect(first).toBe("loaded");
    expect(second).toBe("loaded");
    expect(loads).toBe(1);
    expect(cache.get("key")).toBe("loaded");
  });

  test("does not cache failed loads", async () => {
    const { cache } = makeCache();
    let loads = 0;

    await expect(
      cache.getOrLoad("key", async () => {
        loads++;
        throw new Error("boom");
      })
    ).rejects.toThrow("boom");

    await expect(
      cache.getOrLoad("key", async () => {
        loads++;
        return "recovered";
      })
    ).resolves.toBe("recovered");

    expect(loads).toBe(2);
    expect(cache.get("key")).toBe("recovered");
  });

  test("clear() prevents an in-flight load from repopulating the cache", async () => {
    const { cache } = makeCache();
    let resolveLoad!: (value: string) => void;

    const pending = cache.getOrLoad(
      "key",
      () =>
        new Promise<string>((resolve) => {
          resolveLoad = resolve;
        })
    );

    cache.clear();
    resolveLoad("stale");

    await expect(pending).resolves.toBe("stale");
    expect(cache.get("key")).toBeNull();
    expect(cache.stats().entries).toBe(0);
  });

  test("clear() resets entries, bytes, and stats", () => {
    const { cache } = makeCache();
    cache.set("a", "aaaa");
    cache.get("a");
    cache.get("b");

    cache.clear();

    expect(cache.stats()).toEqual({
      entries: 0,
      bytes: 0,
      hits: 0,
      misses: 0,
      evictions: 0,
      expirations: 0,
      inFlight: 0,
    });
  });

  test("delete() removes an entry and its bytes", () => {
    const { cache } = makeCache();
    cache.set("a", "aaaa");

    expect(cache.delete("a")).toBe(true);
    expect(cache.delete("a")).toBe(false);
    expect(cache.stats()).toMatchObject({ entries: 0, bytes: 0 });
  });

  test("serves stale data while one background load refreshes it", async () => {
    const { cache, advance } = makeCache({ ttlMs: 1_000 });
    cache.set("key", "old", 1_000, 5_000);
    advance(1_001);

    let loads = 0;
    let resolveLoad!: (value: string) => void;
    const load = () => {
      loads++;
      return new Promise<string>((resolve) => {
        resolveLoad = resolve;
      });
    };

    const [first, second] = await Promise.all([
      cache.getOrLoadStaleWhileRevalidate("key", load, 1_000, 5_000),
      cache.getOrLoadStaleWhileRevalidate("key", load, 1_000, 5_000),
    ]);
    expect(first).toBe("old");
    expect(second).toBe("old");
    expect(loads).toBe(1);

    resolveLoad("new");
    await Promise.resolve();
    await Promise.resolve();
    expect(cache.get("key")).toBe("new");
  });

  test("keeps stale data after a failed refresh until the stale TTL expires", async () => {
    const { cache, advance } = makeCache({ ttlMs: 1_000 });
    cache.set("key", "old", 1_000, 2_000);
    advance(1_001);

    await expect(
      cache.getOrLoadStaleWhileRevalidate(
        "key",
        async () => {
          throw new Error("refresh failed");
        },
        1_000,
        2_000
      )
    ).resolves.toBe("old");
    await Promise.resolve();

    expect(cache.get("key")).toBeNull();
    advance(2_000);
    cache.pruneExpired();
    expect(cache.stats().entries).toBe(0);
  });

  test("default byte estimation counts UTF-8 bytes", () => {
    const cache = new TtlLruCache<string>({ maxBytes: 1_000 });
    cache.set("unicode", "🎵");
    expect(cache.stats().bytes).toBe(Buffer.byteLength('"🎵"', "utf8") + 64);
  });
});
