import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  clearBandcampCaches,
  exploreBandcamp,
  fetchBatchReleaseDetails,
  parseBandcampReleasePage,
  searchBandcampReleases,
} from "./bandcamp";
import {
  collectorsFixture,
  createBandcampFetchMock,
  fanCollectionData,
  pageCalls,
  type BandcampFetchState,
} from "./testFixtures";

const realFetch = globalThis.fetch;

function htmlResponse(html: string): Response {
  return new Response(html, { headers: { "Content-Type": "text/html" } });
}

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json" },
  });
}

function encodedProperties(value: unknown): string {
  return JSON.stringify(value).replace(/"/g, "&quot;");
}

beforeEach(() => {
  clearBandcampCaches();
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Bandcamp URL validation", () => {
  test("rejects missing, non-Bandcamp, and non-http URLs without fetching", async () => {
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return htmlResponse("");
    }) as unknown as typeof fetch;

    await expect(exploreBandcamp({ url: "   " })).rejects.toThrow(
      "Please provide a Bandcamp track or album URL."
    );
    await expect(exploreBandcamp({ url: "https://example.com/album/x" })).rejects.toThrow(
      "bandcamp.com"
    );
    await expect(exploreBandcamp({ url: "file:///etc/passwd" })).rejects.toThrow(
      "Only Bandcamp"
    );
    await expect(
      exploreBandcamp({ url: "https://artist.bandcamp.com:8443/album/x" })
    ).rejects.toThrow("valid Bandcamp");
    await expect(exploreBandcamp({ url: "not a url" })).rejects.toThrow("valid Bandcamp");

    expect(fetches).toBe(0);
  });
});

describe("parseBandcampReleasePage", () => {
  test("rejects a page that does not describe a release", async () => {
    globalThis.fetch = (async () =>
      htmlResponse("<html><body>nothing to see</body></html>")) as unknown as typeof fetch;

    await expect(
      parseBandcampReleasePage("https://artist.bandcamp.com/album/unknown")
    ).rejects.toThrow("Bandcamp returned an invalid release page");
  });

  test("falls back to data-tralbum metadata and parses tracks", async () => {
    const tralbum = {
      id: 77,
      item_type: "track",
      current: { title: "Neon Track" },
      artist: "Neon Artist",
      art_id: 77,
      album_url: "/album/parent-album",
      trackinfo: [
        {
          id: 901,
          title: "Neon",
          track_num: 2,
          duration: 61,
          file: { "mp3-128": "//cdn.example/stream" },
        },
      ],
    };
    const html = `<html><body>
      <div data-tralbum="${encodedProperties(tralbum)}"></div>
      <a class="tag" href="/tag/ambient">Ambient</a>
      <a href="/album/parent-album">Parent album</a>
    </body></html>`;
    globalThis.fetch = (async () => htmlResponse(html)) as unknown as typeof fetch;

    const parsed = await parseBandcampReleasePage(
      "https://artist.bandcamp.com/track/neon"
    );

    expect(parsed).toMatchObject({
      tralbumType: "t",
      tralbumId: 77,
      title: "Neon Track",
      artist: "Neon Artist",
      artUrl: "https://f4.bcbits.com/img/a77_16.jpg",
      albumUrl: "https://artist.bandcamp.com/album/parent-album",
      tags: ["ambient"],
    });
    expect(parsed.tracks).toEqual([
      {
        id: 901,
        title: "Neon",
        artist: "Neon Artist",
        trackNumber: 2,
        duration: 61,
        streamUrl: "https://cdn.example/stream",
      },
    ]);
  });
});

describe("exploreBandcamp album fallback", () => {
  test("falls back to the parent album when a track has no supporters", async () => {
    const trackPage = `<html><head>
      <meta name="bc-page-properties" content="${encodedProperties({ item_type: "t", item_id: 55 })}">
      <meta property="og:title" content="Lone Track, by Seed Artist">
    </head><body>
      <script type="application/ld+json">${JSON.stringify({
        "@context": "https://schema.org",
        "@type": "MusicRecording",
        inAlbum: { "@type": "MusicAlbum", "@id": "/album/parent-album" },
      })}</script>
    </body></html>`;
    const albumPage = `<html><head>
      <meta name="bc-page-properties" content="${encodedProperties({ item_type: "a", item_id: 56 })}">
      <meta property="og:title" content="Parent Album, by Seed Artist">
    </head></html>`;

    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes("/api/tralbumcollectors/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({
          results: body.tralbum_id === 56 ? collectorsFixture : [],
        });
      }
      if (url.includes("/api/fancollection/")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse(fanCollectionData(Number(body?.count || 0)));
      }
      if (url.includes("/album/parent-album")) return htmlResponse(albumPage);
      if (url.includes("/track/lone-track")) return htmlResponse(trackPage);
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await exploreBandcamp({
      url: "https://artist.bandcamp.com/track/lone-track",
      fanCount: 15,
      freshnessCount: 15,
      maxResults: 10,
    });

    expect(result.seed.usedAlbumFallback).toBe(true);
    expect(result.seed.url).toBe("https://artist.bandcamp.com/album/parent-album");
    expect(result.seed.tralbumId).toBe(56);
    expect(result.seed.totalSupportersFound).toBe(collectorsFixture.length);
    expect(result.seed.sampledSupportersCount).toBe(collectorsFixture.length);
    expect(result.releases).toHaveLength(5);
    expect(result.releases.every((release) => release.sharedSupportersCount === 2)).toBe(true);
  });

  test("returns an empty result when a track has no supporters and no parent album", async () => {
    const trackPage = `<html><head>
      <meta name="bc-page-properties" content="${encodedProperties({ item_type: "t", item_id: 55 })}">
      <meta property="og:title" content="Lone Track, by Seed Artist">
    </head></html>`;

    globalThis.fetch = (async (input: string | URL | Request) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/api/tralbumcollectors/")) return jsonResponse({ results: [] });
      if (url.includes("/track/lone-track")) return htmlResponse(trackPage);
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const result = await exploreBandcamp({
      url: "https://artist.bandcamp.com/track/lone-track",
      fanCount: 15,
    });

    expect(result.seed.usedAlbumFallback).toBe(false);
    expect(result.seed.totalSupportersFound).toBe(0);
    expect(result.seed.sampledSupportersCount).toBe(0);
    expect(result.releases).toEqual([]);
  });
});

describe("searchBandcampReleases", () => {
  test("returns no results for an empty query without making a request", async () => {
    let fetches = 0;
    globalThis.fetch = (async () => {
      fetches++;
      return htmlResponse("");
    }) as unknown as typeof fetch;

    await expect(searchBandcampReleases("   ")).resolves.toEqual([]);
    expect(fetches).toBe(0);
  });

  test("parses album and track results and decodes entities", async () => {
    const html = `
      <li class="searchresult data-search">
        <div class="itemtype">ALBUM</div>
        <div class="heading"><a href="https://testartist.bandcamp.com/album/release-2?from=search">Release &amp; Two</a></div>
        <div class="subhead">by Test Artist</div>
        <img src="https://f4.bcbits.com/img/a2_16.jpg" />
      </li>
      <li class="searchresult data-search">
        <div class="itemtype">TRACK</div>
        <div class="heading"><a href="https://testartist.bandcamp.com/track/single">Single</a></div>
        <div class="subhead">by Another Artist</div>
      </li>
      `;
    globalThis.fetch = (async () => htmlResponse(html)) as unknown as typeof fetch;

    const results = await searchBandcampReleases("release");

    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      type: "a",
      title: "Release & Two",
      artist: "Test Artist",
      url: "https://testartist.bandcamp.com/album/release-2",
      artUrl: "https://f4.bcbits.com/img/a2_16.jpg",
      info: "Album",
    });
    expect(results[1]).toMatchObject({
      type: "t",
      title: "Single",
      artist: "Another Artist",
      info: "Track",
    });
  });
});

describe("fetchBatchReleaseDetails key safety", () => {
  test("ignores invalid keys and never poisons another release's cached details", async () => {
    const state: BandcampFetchState = { calls: [], failAllRequests: false };
    globalThis.fetch = createBandcampFetchMock(state) as typeof fetch;
    const itemUrl = "https://artist.bandcamp.com/album/two";

    const invalid = await fetchBatchReleaseDetails({
      items: [{ key: "not-a-key", itemUrl }],
    });
    expect(invalid.details["not-a-key"]).toBeUndefined();
    expect(pageCalls(state.calls)).toHaveLength(0);

    const unfetchable = await fetchBatchReleaseDetails({
      items: [{ key: "a1", itemUrl: "not a url" }],
    });
    expect(unfetchable.details.a1).toBeUndefined();
    expect(pageCalls(state.calls)).toHaveLength(0);

    // The page describes a2, so a request against a1 must not return its data.
    const mismatch = await fetchBatchReleaseDetails({
      items: [{ key: "a1", itemUrl }],
    });
    expect(mismatch.details.a1).toBeUndefined();
    expect(pageCalls(state.calls)).toHaveLength(1);

    // The actual release is still cached under its canonical key.
    const canonical = await fetchBatchReleaseDetails({
      items: [{ key: "a2", itemUrl }],
    });
    expect(canonical.details.a2.tags).toEqual(["ambient"]);
    expect(canonical.details.a2.tracks).toEqual([]);
    expect(pageCalls(state.calls)).toHaveLength(1);
  });
});
