import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { clearBandcampCaches, resetOutboundLimiterForTests } from "./bandcamp";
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
  resetOutboundLimiterForTests();
  resetRateLimitsForTests();
  state.calls = [];
  state.failAllRequests = false;
  state.statusOverride = undefined;
  state.retryAfter = undefined;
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

  test("styles.css returns an ETag and 304 for a matching If-None-Match", async () => {
    const first = await handleRequest(
      new Request("http://localhost/styles.css"),
      stubServer,
      false
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("no-cache");
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await handleRequest(
      new Request("http://localhost/styles.css", {
        headers: { "If-None-Match": etag! },
      }),
      stubServer,
      false
    );
    expect(second.status).toBe(304);
    expect(second.headers.get("ETag")).toBe(etag);
  });

  test("app.js returns an ETag and 304 for a matching If-None-Match", async () => {
    const first = await handleRequest(new Request("http://localhost/app.js"), stubServer, false);
    expect(first.status).toBe(200);
    const etag = first.headers.get("ETag");
    expect(etag).toBeTruthy();

    const second = await handleRequest(
      new Request("http://localhost/app.js", {
        headers: { "If-None-Match": `W/${etag}` },
      }),
      stubServer,
      false
    );
    expect(second.status).toBe(304);
    expect(second.headers.get("ETag")).toBe(etag);
  });

  test("gzip-compresses static assets when the client accepts it", async () => {
    const res = await handleRequest(
      new Request("http://localhost/styles.css", {
        headers: { "Accept-Encoding": "gzip, br" },
      }),
      stubServer,
      false
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Encoding")).toBe("gzip");
    expect(res.headers.get("Vary")).toContain("Accept-Encoding");

    const compressed = new Uint8Array(await res.arrayBuffer());
    const text = new TextDecoder().decode(Bun.gunzipSync(compressed));
    expect(text).toContain(":root");
  });

  test("serves icon.svg and favicon routes with image/svg+xml and ETag support", async () => {
    const iconRes = await handleRequest(
      new Request("http://localhost/icon.svg"),
      stubServer,
      false
    );
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get("Content-Type")).toBe("image/svg+xml; charset=utf-8");
    const etag = iconRes.headers.get("ETag");
    expect(etag).toBeTruthy();
    expect(await iconRes.text()).toContain("<svg");

    const faviconRes = await handleRequest(
      new Request("http://localhost/favicon.ico", {
        headers: { "If-None-Match": etag! },
      }),
      stubServer,
      false
    );
    expect(faviconRes.status).toBe(304);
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

describe("rate limiting", () => {
  test("relays Bandcamp throttling as a structured 429", async () => {
    resetOutboundLimiterForTests({ rateLimitCooldownMs: 5000 });
    state.statusOverride = 429;
    state.retryAfter = "3";

    const response = await handleRequest(
      new Request("http://localhost/api/search?q=dub"),
      stubServer,
      false
    );

    expect(response.status).toBe(429);
    expect(response.headers.get("Retry-After")).toBe("3");
    expect(await response.json()).toMatchObject({
      code: "BANDCAMP_RATE_LIMITED",
      source: "bandcamp",
      retryAfterSeconds: 3,
    });
  });

  test("rejects explore requests over the per-IP limit with Retry-After", async () => {
    for (let i = 0; i < 10; i++) {
      const res = await handleRequest(
        postJson("/api/explore", exploreBody(1)),
        stubServer,
        false
      );
      expect(res.status).toBe(200);
    }

    const limited = await handleRequest(
      postJson("/api/explore", exploreBody(1)),
      stubServer,
      false
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect((await limited.json()).error).toContain("Too many explore requests");
  });

  test("ignores spoofed X-Forwarded-For from an untrusted socket peer", async () => {
    const searchRequest = (client: string) =>
      new Request("http://localhost/api/search?q=dub&mock=1", {
        headers: { "X-Forwarded-For": client },
      });

    for (let i = 0; i < 60; i++) {
      const res = await handleRequest(searchRequest("203.0.113.7"), stubServer, false);
      expect(res.status).toBe(200);
    }

    const limited = await handleRequest(searchRequest("203.0.113.8"), stubServer, false);
    expect(limited.status).toBe(429);
  });
});

describe("server routes", () => {
  test("reports mock mode and developer tools from /api/config", async () => {
    const mockEnabled = await handleRequest(
      new Request("http://localhost/api/config"),
      stubServer,
      true,
      false
    );
    expect(mockEnabled.status).toBe(200);
    expect(await mockEnabled.json()).toEqual({
      defaultMockMode: true,
      devTools: true,
    });

    const devEnabled = await handleRequest(
      new Request("http://localhost/api/config"),
      stubServer,
      false,
      true
    );
    expect(devEnabled.status).toBe(200);
    expect(await devEnabled.json()).toEqual({
      defaultMockMode: false,
      devTools: true,
    });

    const disabled = await handleRequest(
      new Request("http://localhost/api/config"),
      stubServer,
      false,
      false
    );
    expect(disabled.status).toBe(200);
    expect(await disabled.json()).toEqual({
      defaultMockMode: false,
      devTools: false,
    });
  });

  test("server-wide mock mode exposes developer tools even outside dev mode", async () => {
    const res = await handleRequest(
      new Request("http://localhost/api/config"),
      stubServer,
      true,
      false
    );
    const data = await res.json();
    expect(data.defaultMockMode).toBe(true);
    expect(data.devTools).toBe(true);
  });

  test("serves mock search results without calling Bandcamp on a dev server", async () => {
    const res = await handleRequest(
      new Request("http://localhost/api/search?q=dub&mock=1"),
      stubServer,
      false,
      true
    );
    expect(res.status).toBe(200);

    const data = await res.json();
    expect(data.mockMode).toBe(true);
    expect(data.results.length).toBeGreaterThan(0);
    expect(searchCalls(state.calls)).toHaveLength(0);
  });

  test("returns 404 for unknown routes and wrong methods", async () => {
    const notFound = await handleRequest(
      new Request("http://localhost/nope"),
      stubServer,
      false
    );
    expect(notFound.status).toBe(404);

    const wrongMethod = await handleRequest(
      new Request("http://localhost/api/config", { method: "POST" }),
      stubServer,
      false
    );
    expect(wrongMethod.status).toBe(404);
  });

  test("varies on Accept-Encoding without gzipping small responses", async () => {
    const res = await handleRequest(
      new Request("http://localhost/api/config", {
        headers: { "Accept-Encoding": "gzip" },
      }),
      stubServer,
      false
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Vary")).toContain("Accept-Encoding");
    expect(res.headers.get("Content-Encoding")).toBeNull();
  });

  test("serves a full mock WAV and honors byte ranges on a dev server", async () => {
    const full = await handleRequest(
      new Request("http://localhost/api/mock-audio?dur=10"),
      stubServer,
      false,
      true
    );
    expect(full.status).toBe(200);
    expect(full.headers.get("Content-Type")).toBe("audio/wav");
    expect(full.headers.get("Accept-Ranges")).toBe("bytes");

    const fullBytes = new Uint8Array(await full.arrayBuffer());
    const riff = String.fromCharCode(...fullBytes.subarray(0, 4));
    expect(riff).toBe("RIFF");
    expect(full.headers.get("Content-Length")).toBe(String(fullBytes.byteLength));

    const partial = await handleRequest(
      new Request("http://localhost/api/mock-audio?dur=10", {
        headers: { Range: "bytes=0-99" },
      }),
      stubServer,
      false,
      true
    );
    expect(partial.status).toBe(206);
    expect(partial.headers.get("Content-Range")).toBe(
      `bytes 0-99/${fullBytes.byteLength}`
    );
    expect(partial.headers.get("Content-Length")).toBe("100");
    expect((await partial.arrayBuffer()).byteLength).toBe(100);

    // A range starting past the end falls back to the full response.
    const unsatisfiable = await handleRequest(
      new Request("http://localhost/api/mock-audio?dur=10", {
        headers: { Range: "bytes=99999999-" },
      }),
      stubServer,
      false,
      true
    );
    expect(unsatisfiable.status).toBe(200);
  });
});

describe("mock routes on production servers", () => {
  test("ignores the client mock flag and calls Bandcamp instead", async () => {
    const explore = await handleRequest(
      postJson("/api/explore", { ...exploreBody(15), mock: true }),
      stubServer,
      false
    );
    expect(explore.status).toBe(200);
    expect((await explore.json()).mockMode).toBe(false);
    expect(pageCalls(state.calls).length).toBeGreaterThan(0);

    const details = await handleRequest(
      postJson("/api/details", {
        items: [{ key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" }],
        mock: true,
      }),
      stubServer,
      false
    );
    expect(details.status).toBe(200);
    expect((await details.json()).mockMode).toBe(false);

    const search = await handleRequest(
      new Request("http://localhost/api/search?q=dub&mock=1"),
      stubServer,
      false
    );
    expect(search.status).toBe(200);
    expect((await search.json()).mockMode).toBe(false);
    expect(searchCalls(state.calls)).toHaveLength(1);
  });

  test("does not synthesize mock audio", async () => {
    for (const path of ["/api/mock-audio?dur=10", "/api/mock-audio?dur=10&mock=1"]) {
      const res = await handleRequest(new Request(`http://localhost${path}`), stubServer, false);
      expect(res.status).toBe(404);
    }
  });

  test("still serves mock data and mock audio in server-wide mock mode", async () => {
    const search = await handleRequest(
      new Request("http://localhost/api/search?q=dub&mock=1"),
      stubServer,
      true
    );
    expect((await search.json()).mockMode).toBe(true);

    const audio = await handleRequest(
      new Request("http://localhost/api/mock-audio?dur=10"),
      stubServer,
      true
    );
    expect(audio.status).toBe(200);
    expect(searchCalls(state.calls)).toHaveLength(0);
  });
});
