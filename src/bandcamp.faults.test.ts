import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearBandcampCaches,
  exploreBandcamp,
  fetchBatchReleaseDetails,
  fetchFanCollection,
  fetchReleaseCollectors,
  parseBandcampReleasePage,
  resetOutboundLimiterForTests,
  searchBandcampReleases,
} from "./bandcamp";
import {
  createBandcampFetchMock,
  fanCollectionData,
  pageHtml,
  type BandcampFetchState,
} from "./testFixtures";

const realFetch = globalThis.fetch;
const state: BandcampFetchState = { calls: [], failAllRequests: false };

function htmlResponse(html: string, status = 200, headers?: HeadersInit): Response {
  return new Response(html, { status, headers });
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json" },
  });
}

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

describe("Bandcamp fault and cache regressions", () => {
  test("canonicalizes tracking parameters before caching release pages", async () => {
    const first = await parseBandcampReleasePage(
      "https://artist.bandcamp.com/album/seed?utm_source=search#tracks"
    );
    const second = await parseBandcampReleasePage(
      "https://artist.bandcamp.com/album/seed?from=search"
    );

    expect(second).toEqual(first);
    expect(state.calls).toHaveLength(1);
  });

  test("does not cache parser failures as successful empty pages", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return htmlResponse("<html><body>not a release</body></html>");
    }) as unknown as typeof fetch;

    await expect(parseBandcampReleasePage("https://artist.bandcamp.com/album/broken")).rejects.toThrow(
      "invalid release page"
    );
    await expect(parseBandcampReleasePage("https://artist.bandcamp.com/album/broken")).rejects.toThrow(
      "invalid release page"
    );
    expect(calls).toBe(2);
  });

  test("caches valid empty searches but not malformed search responses", async () => {
    let mode: "empty" | "malformed" = "empty";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return htmlResponse(
        mode === "empty"
          ? "<html><body><p>No results</p></body></html>"
          : '<html><body><li class="searchresult data-search"><div class="heading"><a href="https://artist.bandcamp.com/album/a">A</a></div></li></body></html>'
      );
    }) as unknown as typeof fetch;

    await expect(searchBandcampReleases("nothing")).resolves.toEqual([]);
    await expect(searchBandcampReleases("nothing")).resolves.toEqual([]);
    expect(calls).toBe(1);

    mode = "malformed";
    await expect(searchBandcampReleases("broken")).rejects.toThrow("invalid search page");
    await expect(searchBandcampReleases("broken")).rejects.toThrow("invalid search page");
    expect(calls).toBe(3);
  });

  test("reuses exhausted fan collections but refetches partial responses", async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      state.calls.push({ url, method: init?.method || "GET", body: null });
      const body = JSON.parse(String(init?.body || "{}"));
      const items = fanCollectionData(2).items;
      return jsonResponse({
        items,
        tracklists: fanCollectionData(2).tracklists,
        ...(body.fan_id === 1002 ? { has_more: true } : {}),
      });
    }) as unknown as typeof fetch;

    await fetchFanCollection(1001, 50);
    await fetchFanCollection(1001, 50);
    expect(state.calls).toHaveLength(1);

    await fetchFanCollection(1002, 50);
    await fetchFanCollection(1002, 50);
    expect(state.calls).toHaveLength(3);
  });

  test("surfaces malformed collector responses instead of reporting zero supporters", async () => {
    globalThis.fetch = (async () => jsonResponse({ unexpected: true })) as unknown as typeof fetch;

    await expect(fetchReleaseCollectors("artist.bandcamp.com", "a", 1)).rejects.toThrow(
      "invalid collectors response"
    );
  });

  test("deduplicates aliased detail keys before scheduling page fetches", async () => {
    const result = await fetchBatchReleaseDetails({
      items: [
        { key: "a2", itemUrl: "https://artist.bandcamp.com/album/two?from=search" },
        { key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" },
      ],
    });

    expect(result.details.a2.tags).toEqual(["ambient"]);
    expect(state.calls).toHaveLength(1);
  });

  test("uses the final redirect host for collector API requests", async () => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      state.calls.push({ url, method: init?.method || "GET", body: null });
      if (url === "https://alias.bandcamp.com/album/seed") {
        return htmlResponse("", 302, { Location: "https://artist.bandcamp.com/album/seed" });
      }
      if (url === "https://artist.bandcamp.com/album/seed") return htmlResponse(pageHtml(1));
      if (url.includes("/api/tralbumcollectors/")) return jsonResponse({ results: [] });
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const result = await exploreBandcamp({ url: "https://alias.bandcamp.com/album/seed" });
    expect(result.seed.title).toBe("Release 1");
    expect(state.calls.some((call) => call.url.startsWith("https://artist.bandcamp.com/api/"))).toBe(true);
    expect(state.calls.some((call) => call.url.startsWith("https://alias.bandcamp.com/api/"))).toBe(false);
  });

  test("upgrades HTTP input to HTTPS and honors pre-aborted requests", async () => {
    await parseBandcampReleasePage("http://artist.bandcamp.com/album/seed");
    expect(state.calls[0].url).toBe("https://artist.bandcamp.com/album/seed");

    const controller = new AbortController();
    controller.abort();
    const callsBefore = state.calls.length;
    await expect(
      parseBandcampReleasePage("https://artist.bandcamp.com/album/other", {
        signal: controller.signal,
      })
    ).rejects.toThrow();
    expect(state.calls).toHaveLength(callsBefore);
  });
});
