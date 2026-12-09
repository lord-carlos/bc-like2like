import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearBandcampCaches } from "./bandcamp";
import { handleRequest, resetRateLimitsForTests, type RequestServer } from "./server";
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
const stubServer: RequestServer = {
  requestIP: () => ({ address: "127.0.0.1" }),
};

function postJson(path: string, body: unknown): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function exploreBody(fanCount: number) {
  return {
    url: "https://artist.bandcamp.com/album/seed",
    sortOrder: "most_shared",
    supporterMode: "recent",
    fanCount,
    freshnessCount: 15,
    maxResults: 10,
    mock: false,
  };
}

beforeEach(() => {
  clearBandcampCaches();
  resetRateLimitsForTests();
  state.calls = [];
  state.failAllRequests = false;
  globalThis.fetch = createBandcampFetchMock(state) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("cached API endpoints", () => {
  test("repeated /api/explore requests make no extra Bandcamp calls", async () => {
    const first = await handleRequest(
      postJson("/api/explore", exploreBody(1)),
      stubServer,
      false
    );
    expect(first.status).toBe(200);

    const firstData = await first.json();
    expect(firstData.releases).toHaveLength(5);
    expect(pageCalls(state.calls)).toHaveLength(1);
    expect(collectorCalls(state.calls)).toHaveLength(1);
    expect(fanCalls(state.calls)).toHaveLength(1);

    const second = await handleRequest(
      postJson("/api/explore", exploreBody(1)),
      stubServer,
      false
    );
    expect(second.status).toBe(200);

    const secondData = await second.json();
    expect(secondData.releases.map((release: any) => release.key)).toEqual(
      firstData.releases.map((release: any) => release.key)
    );
    expect(pageCalls(state.calls)).toHaveLength(1);
    expect(collectorCalls(state.calls)).toHaveLength(1);
    expect(fanCalls(state.calls)).toHaveLength(1);
  });

  test("a deeper search reuses collectors and already-cached fans", async () => {
    const first = await handleRequest(
      postJson("/api/explore", exploreBody(1)),
      stubServer,
      false
    );
    expect(first.status).toBe(200);
    expect(collectorCalls(state.calls)).toHaveLength(1);
    expect(fanCalls(state.calls)).toHaveLength(1);

    const second = await handleRequest(
      postJson("/api/explore", exploreBody(2)),
      stubServer,
      false
    );
    expect(second.status).toBe(200);

    const data = await second.json();
    expect(data.releases).toHaveLength(5);
    expect(data.releases.every((release: any) => release.sharedSupportersCount === 2)).toBe(true);
    expect(collectorCalls(state.calls)).toHaveLength(1);
    expect(fanCalls(state.calls)).toHaveLength(2);
  });

  test("repeated /api/details requests hit the details cache", async () => {
    const body = {
      items: [{ key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" }],
      mock: false,
    };

    const first = await handleRequest(postJson("/api/details", body), stubServer, false);
    expect(first.status).toBe(200);
    const firstData = await first.json();
    expect(firstData.details.a2.key).toBe("a2");
    expect(pageCalls(state.calls).filter((call) => call.url.includes("/album/two"))).toHaveLength(
      1
    );

    const second = await handleRequest(postJson("/api/details", body), stubServer, false);
    expect(second.status).toBe(200);
    await second.json();
    expect(pageCalls(state.calls).filter((call) => call.url.includes("/album/two"))).toHaveLength(
      1
    );
  });

  test("repeated /api/search requests hit the search cache", async () => {
    const first = await handleRequest(
      new Request("http://localhost/api/search?q=dub"),
      stubServer,
      false
    );
    expect(first.status).toBe(200);
    const firstData = await first.json();
    expect(firstData.results).toHaveLength(1);
    expect(searchCalls(state.calls)).toHaveLength(1);

    const second = await handleRequest(
      new Request("http://localhost/api/search?q=dub"),
      stubServer,
      false
    );
    expect(second.status).toBe(200);
    await second.json();
    expect(searchCalls(state.calls)).toHaveLength(1);
  });
});
