import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import * as bandcamp from "./bandcamp";
import {
  handleRequest,
  resetAdmissionForTests,
  resetRateLimitsForTests,
  type RequestServer,
} from "./server";

const server: RequestServer = { requestIP: () => ({ address: "127.0.0.1" }) };

beforeEach(() => {
  resetRateLimitsForTests();
  resetAdmissionForTests();
});

afterEach(() => {
  // Restore spies even when an assertion fails.
  mock.restore();
});

function optionsFrom(call: unknown[]): { signal: AbortSignal } | undefined {
  expect(call).toHaveLength(2);
  return (call as unknown as [unknown, { signal: AbortSignal }])[1];
}

describe("request cancellation propagation", () => {
  test("passes req.signal to exploreBandcamp", async () => {
    const controller = new AbortController();
    const spy = spyOn(bandcamp, "exploreBandcamp").mockResolvedValue({
      seed: {
        title: "Seed", artist: "Artist", url: "https://artist.bandcamp.com/album/seed",
        tralbumType: "a", tralbumId: 1, totalSupportersFound: 0, sampledSupportersCount: 0,
        usedAlbumFallback: false, tags: [],
      },
      releases: [], mockMode: false,
    });
    const request = new Request("http://localhost/api/explore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://artist.bandcamp.com/album/seed" }),
      signal: controller.signal,
    });
    expect((await handleRequest(request, server, false)).status).toBe(200);
    expect(optionsFrom(spy.mock.calls[0])?.signal).toBe(controller.signal);
  });

  test("passes req.signal to fetchBatchReleaseDetails", async () => {
    const controller = new AbortController();
    const spy = spyOn(bandcamp, "fetchBatchReleaseDetails").mockResolvedValue({
      details: {}, mockMode: false,
    });
    const request = new Request("http://localhost/api/details", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: [{ key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" }] }),
      signal: controller.signal,
    });
    expect((await handleRequest(request, server, false)).status).toBe(200);
    expect(optionsFrom(spy.mock.calls[0])?.signal).toBe(controller.signal);
  });

  test("passes req.signal to searchBandcampReleases", async () => {
    const controller = new AbortController();
    const spy = spyOn(bandcamp, "searchBandcampReleases").mockResolvedValue([]);
    const request = new Request("http://localhost/api/search?q=dub", {
      signal: controller.signal,
    });
    expect((await handleRequest(request, server, false)).status).toBe(200);
    expect(optionsFrom(spy.mock.calls[0])?.signal).toBe(controller.signal);
  });
});
