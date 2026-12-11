import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearBandcampCaches,
  fetchBatchReleaseDetails,
  fetchFanCollection,
  fetchReleaseCollectors,
  getBandcampCacheStats,
  parseBandcampReleasePage,
  resetOutboundLimiterForTests,
  searchBandcampReleases,
} from "./bandcamp";
import {
  collectorCalls,
  createBandcampFetchMock,
  fanCalls,
  pageCalls,
  searchCalls,
  type BandcampFetchState,
} from "./testFixtures";

const realFetch = globalThis.fetch;
const state: BandcampFetchState = { calls: [], failAllRequests: false };

beforeEach(() => {
  clearBandcampCaches();
  resetOutboundLimiterForTests();
  state.calls = [];
  state.failAllRequests = false;
  state.statusOverride = undefined;
  state.retryAfter = undefined;
  globalThis.fetch = createBandcampFetchMock(state) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Bandcamp low-level caches", () => {
  test("caches parsed release pages", async () => {
    const first = await parseBandcampReleasePage("https://artist.bandcamp.com/album/seed");
    const second = await parseBandcampReleasePage("https://artist.bandcamp.com/album/seed");

    expect(second).toEqual(first);
    expect(first.tralbumId).toBe(1);
    expect(pageCalls(state.calls)).toHaveLength(1);
    expect(getBandcampCacheStats().entries).toBeGreaterThan(0);
  });

  test("caches collector lists", async () => {
    const first = await fetchReleaseCollectors("artist.bandcamp.com", "a", 1);
    const second = await fetchReleaseCollectors("artist.bandcamp.com", "a", 1);

    expect(second).toEqual(first);
    expect(first).toHaveLength(2);
    expect(collectorCalls(state.calls)).toHaveLength(1);
  });

  test("reuses fan collection data and upgrades to a larger depth on demand", async () => {
    const shallow = await fetchFanCollection(1001, 2);
    expect(shallow.items).toHaveLength(2);
    expect(fanCalls(state.calls)).toHaveLength(1);

    const sameDepth = await fetchFanCollection(1001, 2);
    expect(sameDepth.items).toHaveLength(2);
    expect(fanCalls(state.calls)).toHaveLength(1);

    // A smaller depth is sliced from the cached larger response.
    const evenSmaller = await fetchFanCollection(1001, 1);
    expect(evenSmaller.items).toHaveLength(1);
    expect(fanCalls(state.calls)).toHaveLength(1);

    // Requesting more data refetches and replaces the cached depth.
    const deeper = await fetchFanCollection(1001, 5);
    expect(deeper.items).toHaveLength(5);
    expect(fanCalls(state.calls)).toHaveLength(2);

    const slicedAgain = await fetchFanCollection(1001, 3);
    expect(slicedAgain.items).toHaveLength(3);
    expect(fanCalls(state.calls)).toHaveLength(2);
  });

  test("shares one fan fetch between concurrent callers", async () => {
    const [first, second] = await Promise.all([
      fetchFanCollection(1001, 5),
      fetchFanCollection(1001, 5),
    ]);

    expect(first.items).toHaveLength(5);
    expect(second.items).toHaveLength(5);
    expect(fanCalls(state.calls)).toHaveLength(1);
  });

  test("caches search queries case-insensitively", async () => {
    const first = await searchBandcampReleases("Dub");
    const second = await searchBandcampReleases("dub");

    expect(second).toEqual(first);
    expect(first).toHaveLength(1);
    expect(searchCalls(state.calls)).toHaveLength(1);
  });

  test("caches release details and reuses parsed pages", async () => {
    const request = {
      items: [{ key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" }],
      mock: false,
    };

    const first = await fetchBatchReleaseDetails(request);
    const second = await fetchBatchReleaseDetails(request);

    expect(second).toEqual(first);
    expect(first.details.a2.tags).toEqual(["ambient"]);
    expect(pageCalls(state.calls)).toHaveLength(1);
  });

  test("surfaces and does not cache failed collector requests", async () => {
    state.failAllRequests = true;

    await expect(fetchReleaseCollectors("artist.bandcamp.com", "a", 1)).rejects.toThrow(
      "Bandcamp is temporarily unavailable"
    );
    await expect(fetchReleaseCollectors("artist.bandcamp.com", "a", 1)).rejects.toThrow(
      "Bandcamp is temporarily unavailable"
    );
    expect(collectorCalls(state.calls)).toHaveLength(2);
  });

  test("does not cache failed page requests", async () => {
    state.failAllRequests = true;

    await expect(parseBandcampReleasePage("https://artist.bandcamp.com/album/seed")).rejects.toThrow();
    await expect(parseBandcampReleasePage("https://artist.bandcamp.com/album/seed")).rejects.toThrow();
    expect(pageCalls(state.calls)).toHaveLength(2);
  });
});
