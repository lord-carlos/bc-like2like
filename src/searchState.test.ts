import { describe, expect, test } from "bun:test";
import {
  DEFAULT_FILTERS,
  DEFAULT_SEARCH_CORE,
  normalizeFilters,
  normalizeSearchCore,
  sameSearchCore,
  searchCoreFromParams,
  searchCoreKey,
  searchCoreToParams,
  type SearchCore,
} from "./searchState";

const search: SearchCore = {
  url: "https://artist.bandcamp.com/album/release",
  sortOrder: "newest",
  supporterMode: "random",
  fanCount: 60,
  freshnessCount: 150,
  maxResults: 200,
  mock: false,
};

describe("searchCoreToParams", () => {
  test("omits values that match the defaults", () => {
    expect(searchCoreToParams(DEFAULT_SEARCH_CORE).toString()).toBe("");
  });

  test("serializes every non-default option", () => {
    const params = searchCoreToParams(search);
    expect(params.get("url")).toBe(search.url);
    expect(params.get("sort")).toBe("newest");
    expect(params.get("who")).toBe("random");
    expect(params.get("fans")).toBe("60");
    expect(params.get("fresh")).toBe("150");
    expect(params.get("max")).toBe("200");
    expect(params.get("mock")).toBeNull();
  });

  test("adds the mock flag only when mock mode is on", () => {
    const params = searchCoreToParams({ ...DEFAULT_SEARCH_CORE, mock: true });
    expect(params.get("mock")).toBe("1");
  });
});

describe("searchCoreFromParams", () => {
  test("returns null when the URL has neither a seed nor mock mode", () => {
    expect(searchCoreFromParams(new URLSearchParams(""))).toBeNull();
    expect(searchCoreFromParams(new URLSearchParams("sort=newest&fans=60"))).toBeNull();
  });

  test("round-trips a serialized search", () => {
    const parsed = searchCoreFromParams(searchCoreToParams(search));
    expect(parsed).toEqual(search);
  });

  test("applies defaults for missing options", () => {
    const parsed = searchCoreFromParams(
      new URLSearchParams("url=https%3A%2F%2Fartist.bandcamp.com%2Falbum%2Frelease")
    );
    expect(parsed).toEqual({
      ...DEFAULT_SEARCH_CORE,
      url: "https://artist.bandcamp.com/album/release",
    });
    expect(parsed?.fanCount).toBe(15);
  });

  test("preserves an explicit 30-buyer search", () => {
    const parsed = searchCoreFromParams(
      new URLSearchParams("url=https%3A%2F%2Fartist.bandcamp.com%2Falbum%2Frelease&fans=30")
    );
    expect(parsed?.fanCount).toBe(30);
    expect(searchCoreToParams(parsed!).get("fans")).toBe("30");
  });

  test("ignores invalid option values and falls back to defaults", () => {
    const parsed = searchCoreFromParams(
      new URLSearchParams("url=https%3A%2F%2Fa.bandcamp.com%2Ftrack%2Fx&sort=bogus&who=nope&fans=999")
    );
    expect(parsed?.sortOrder).toBe("most_shared");
    expect(parsed?.supporterMode).toBe("recent");
    expect(parsed?.fanCount).toBe(15);
  });

  test("treats mock=1 as a search even without a seed URL", () => {
    const parsed = searchCoreFromParams(new URLSearchParams("mock=1"));
    expect(parsed?.mock).toBe(true);
    expect(parsed?.url).toBe("");
  });
});

describe("searchCoreKey and sameSearchCore", () => {
  test("normalizes whitespace and invalid values before comparing", () => {
    expect(searchCoreKey({ ...search, url: `  ${search.url}  ` })).toBe(searchCoreKey(search));
    expect(sameSearchCore(search, { ...search })).toBe(true);
  });

  test("distinguishes searches with different options", () => {
    expect(sameSearchCore(search, { ...search, fanCount: 30 })).toBe(false);
    expect(sameSearchCore(search, { ...search, mock: true })).toBe(false);
  });
});

describe("normalizeSearchCore", () => {
  test("clamps option values to the supported choices", () => {
    const normalized = normalizeSearchCore({
      url: "  https://a.bandcamp.com/track/x  ",
      sortOrder: "random",
      supporterMode: "random",
      fanCount: -5,
      freshnessCount: 999,
      maxResults: 41,
      mock: true,
    });
    expect(normalized).toEqual({
      url: "https://a.bandcamp.com/track/x",
      sortOrder: "random",
      supporterMode: "random",
      fanCount: 15,
      freshnessCount: 30,
      maxResults: 80,
      mock: true,
    });
  });
});

describe("normalizeFilters", () => {
  test("returns defaults for missing input", () => {
    expect(normalizeFilters(null)).toEqual(DEFAULT_FILTERS);
    expect(normalizeFilters(undefined)).toEqual(DEFAULT_FILTERS);
  });

  test("deduplicates and trims tags and rejects invalid values", () => {
    const filters = normalizeFilters({
      query: "dub",
      tags: [" dub ", "dub", "", 42 as unknown as string, "techno"],
      tagMode: "AND",
      minTracks: 2.9,
      maxTracks: -1,
      minSharedBuyers: 5,
      sortCol: "artist",
      sortAsc: true,
    });

    expect(filters.query).toBe("dub");
    expect(filters.tags).toEqual(["dub", "techno"]);
    expect(filters.tagMode).toBe("AND");
    expect(filters.minTracks).toBe(2);
    expect(filters.maxTracks).toBeNull();
    expect(filters.minSharedBuyers).toBe(5);
    expect(filters.sortCol).toBe("artist");
    expect(filters.sortAsc).toBe(true);
  });

  test("falls back for unsupported min buyers and sort columns", () => {
    const filters = normalizeFilters({
      minSharedBuyers: 4,
      sortCol: "bogus" as never,
    });
    expect(filters.minSharedBuyers).toBe(1);
    expect(filters.sortCol).toBe("shared");
  });

  test("preserves the explicit server-order sort sentinel", () => {
    const filters = normalizeFilters({ sortCol: null, sortAsc: false });
    expect(filters.sortCol).toBeNull();
    expect(filters.sortAsc).toBe(false);
  });

  test("does not share tag arrays between calls", () => {
    const a = normalizeFilters({ tags: ["dub"] });
    const b = normalizeFilters({ tags: ["dub"] });
    expect(a.tags).toEqual(b.tags);
    expect(a.tags).not.toBe(b.tags);
  });
});
