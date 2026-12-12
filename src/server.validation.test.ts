import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  clearBandcampCaches,
  resetOutboundLimiterForTests,
} from "./bandcamp";
import {
  MAX_DETAILS_BODY_BYTES,
  MAX_EXPLORE_BODY_BYTES,
} from "./apiValidation";
import {
  getAdmissionStatsForTests,
  getRateBucketStatsForTests,
  handleRequest,
  resetAdmissionForTests,
  resetRateLimitsForTests,
  updateAdmissionOptionsForTests,
  updateRateLimitOptionsForTests,
  type RequestServer,
} from "./server";
import { createBandcampFetchMock, type BandcampFetchState } from "./testFixtures";

const realFetch = globalThis.fetch;
const state: BandcampFetchState = { calls: [], failAllRequests: false };
let requestNumber = 0;
const stubServer: RequestServer = {
  requestIP: () => ({ address: `192.0.2.${++requestNumber}` }),
};

function rawPost(path: string, body: string): Request {
  return new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });
}

function jsonPost(path: string, body: unknown): Request {
  return rawPost(path, JSON.stringify(body));
}

const validExplore = { url: "https://artist.bandcamp.com/album/seed" };
const validDetails = {
  items: [{ key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" }],
};

beforeEach(() => {
  clearBandcampCaches();
  resetOutboundLimiterForTests();
  resetRateLimitsForTests();
  resetAdmissionForTests();
  updateRateLimitOptionsForTests({ maxClients: 10_000 });
  updateAdmissionOptionsForTests({ maxConcurrent: 64, retryAfterSeconds: 1 });
  requestNumber = 0;
  state.calls = [];
  state.failAllRequests = false;
  state.statusOverride = undefined;
  state.retryAfter = undefined;
  globalThis.fetch = createBandcampFetchMock(state) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("POST request validation", () => {
  test.each([null, 42, "text", true, []])("rejects non-object explore body %j", async (body) => {
    const response = await handleRequest(jsonPost("/api/explore", body), stubServer, false);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "INVALID_REQUEST", source: "app" });
    expect(state.calls).toHaveLength(0);
  });

  test.each([
    {},
    { url: null },
    { url: " " },
    { url: "http://127.0.0.1/admin" },
    { url: "https://bandcamp.com.evil.test/album/seed" },
    { url: "file:///etc/passwd" },
    { url: validExplore.url, unknown: true },
    { url: validExplore.url, mock: "true" },
    { url: validExplore.url, supporterMode: "all" },
    { url: validExplore.url, sortOrder: "popular" },
    { url: validExplore.url, fanCount: "15" },
    { url: validExplore.url, fanCount: 1.5 },
    { url: validExplore.url, fanCount: 0 },
    { url: validExplore.url, fanCount: 121 },
    { url: validExplore.url, freshnessCount: 4 },
    { url: validExplore.url, freshnessCount: 251 },
    { url: validExplore.url, maxResults: 9 },
    { url: validExplore.url, maxResults: 301 },
  ])("rejects malformed explore schema %j", async (body) => {
    const response = await handleRequest(jsonPost("/api/explore", body), stubServer, false);
    expect(response.status).toBe(400);
    expect(state.calls).toHaveLength(0);
  });

  test.each([null, 1, "text", [], {}, { items: null }, { items: [] }])(
    "rejects malformed details envelope %j",
    async (body) => {
      const response = await handleRequest(jsonPost("/api/details", body), stubServer, false);
      expect(response.status).toBe(400);
      expect(state.calls).toHaveLength(0);
    }
  );

  test.each([
    { items: [null] },
    { items: ["a2"] },
    { items: [{ key: "a2" }] },
    { items: [{ key: "a2", itemUrl: "not a url" }] },
    { items: [{ key: "x2", itemUrl: validDetails.items[0].itemUrl }] },
    { items: [{ key: "a2", itemUrl: "http://localhost/two" }] },
    { items: [{ key: "a2", itemUrl: validDetails.items[0].itemUrl, extra: true }] },
    { items: [validDetails.items[0], validDetails.items[0]] },
    { items: Array.from({ length: 21 }, (_, index) => ({
      key: `a${index + 1}`,
      itemUrl: `https://artist.bandcamp.com/album/${index + 1}`,
    })) },
    { items: validDetails.items, mock: 1 },
    { items: validDetails.items, unknown: true },
  ])("rejects malformed details schema %j", async (body) => {
    const response = await handleRequest(jsonPost("/api/details", body), stubServer, false);
    expect(response.status).toBe(400);
    expect(state.calls).toHaveLength(0);
  });

  test("returns 400 rather than an upstream error for malformed JSON", async () => {
    for (const path of ["/api/explore", "/api/details"]) {
      const response = await handleRequest(rawPost(path, "{not-json"), stubServer, false);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ code: "INVALID_REQUEST" });
    }
    expect(state.calls).toHaveLength(0);
  });

  test("rejects oversized bodies using Content-Length and streamed byte counts", async () => {
    const explore = jsonPost("/api/explore", validExplore);
    explore.headers.set("Content-Length", String(MAX_EXPLORE_BODY_BYTES + 1));
    expect((await handleRequest(explore, stubServer, false)).status).toBe(413);

    const oversized = "x".repeat(MAX_EXPLORE_BODY_BYTES + 1);
    const streamed = rawPost("/api/explore", oversized);
    expect(streamed.headers.has("Content-Length")).toBe(false);
    const streamedResponse = await handleRequest(streamed, stubServer, false);
    expect(streamedResponse.status).toBe(413);
    expect(await streamedResponse.json()).toMatchObject({ code: "PAYLOAD_TOO_LARGE" });

    const details = jsonPost("/api/details", validDetails);
    details.headers.set("Content-Length", String(MAX_DETAILS_BODY_BYTES + 1));
    expect((await handleRequest(details, stubServer, false)).status).toBe(413);
  });

  test("preserves successful mock response contracts", async () => {
    const explore = await handleRequest(jsonPost("/api/explore", validExplore), stubServer, true);
    expect(explore.status).toBe(200);
    const exploreData = await explore.json();
    expect(exploreData.mockMode).toBe(true);
    expect(exploreData.seed.title).toBeTruthy();
    expect(Array.isArray(exploreData.releases)).toBe(true);

    const details = await handleRequest(jsonPost("/api/details", validDetails), stubServer, true);
    expect(details.status).toBe(200);
    const data = await details.json();
    expect(data.mockMode).toBe(true);
    expect(data.details.a2.key).toBe("a2");
    expect(state.calls).toHaveLength(0);
  });
});

describe("global resource bounds", () => {
  test("keeps active rate buckets within the configured identity cap", async () => {
    updateRateLimitOptionsForTests({ maxClients: 2 });
    for (let i = 0; i < 5; i++) {
      const response = await handleRequest(
        new Request("http://localhost/api/search?q=dub&mock=1"),
        stubServer,
        false
      );
      expect(response.status).toBe(200);
    }
    expect(getRateBucketStatsForTests().size).toBe(2);
    expect(getRateBucketStatsForTests().maxClients).toBe(2);
  });

  test("saturates rejected rate counters instead of incrementing forever", async () => {
    const fixedServer: RequestServer = { requestIP: () => ({ address: "192.0.2.1" }) };
    for (let i = 0; i < 100; i++) {
      await handleRequest(
        new Request("http://localhost/api/search?q=dub&mock=1"),
        fixedServer,
        false
      );
    }
    const counts = getRateBucketStatsForTests().buckets.map((bucket) => bucket.count);
    expect(counts).toEqual([61]);
  });

  test("returns 503 with Retry-After at the global admission limit and releases slots", async () => {
    updateAdmissionOptionsForTests({ maxConcurrent: 1, retryAfterSeconds: 2 });
    const bandcamp = await import("./bandcamp");
    let release!: () => void;
    const spy = spyOn(bandcamp, "searchBandcampReleases").mockImplementation(
      () => new Promise((resolve) => { release = () => resolve([]); }) as ReturnType<typeof bandcamp.searchBandcampReleases>
    );
    try {
      const first = handleRequest(
        new Request("http://localhost/api/search?q=dub"),
        stubServer,
        false
      );
      expect(getAdmissionStatsForTests().active).toBe(1);
      const saturated = await handleRequest(
        new Request("http://localhost/api/search?q=dub"),
        stubServer,
        false
      );
      expect(saturated.status).toBe(503);
      expect(saturated.headers.get("Retry-After")).toBe("2");
      expect(await saturated.json()).toMatchObject({
        code: "APP_OVERLOADED",
        retryAfterSeconds: 2,
      });
      expect(getAdmissionStatsForTests().active).toBe(1);

      release();
      expect((await first).status).toBe(200);
      expect(getAdmissionStatsForTests().active).toBe(0);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});
