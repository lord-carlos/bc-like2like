import { describe, expect, test } from "bun:test";
import {
  BandcampParseError,
  decodeHtmlEntities,
  parseBandcampReleaseHtml,
  parseBandcampSearchHtml,
} from "./bandcampParser";

const PAGE_URL = "https://sanitized-artist.bandcamp.com/track/sanitized-track";

function attribute(value: string, quote: '"' | "'" = '"'): string {
  const escaped = value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
  return `${quote}${escaped}${quote}`;
}

function tralbumAttribute(value: unknown, quote: '"' | "'" = '"'): string {
  return attribute(JSON.stringify(value), quote);
}

function releaseFixture(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 4242,
    item_type: "track",
    current: { title: "Sanitized Track" },
    artist: "Sanitized Artist",
    art_id: 5150,
    album_id: 8080,
    album_url: "/album/sanitized-parent",
    trackinfo: [
      {
        id: 9001,
        title: "Sanitized Track",
        track_num: 1,
        duration: 123.5,
        file: { "mp3-128": "//cdn.example.test/audio.mp3?token=sanitized" },
      },
    ],
    ...overrides,
  };
}

function releaseHtml(tralbum: unknown, quote: '"' | "'" = '"'): string {
  return `<html><head><meta name="bc-page-properties" content=${attribute(
    JSON.stringify({ item_type: "t", item_id: 4242 }),
    quote
  )}></head><body><div id="pagedata" data-tralbum=${tralbumAttribute(
    tralbum,
    quote
  )}></div></body></html>`;
}

describe("decodeHtmlEntities", () => {
  test("decodes named, numeric, legacy, and astral entities", () => {
    expect(decodeHtmlEntities("&amp;&lt;&gt;&quot;&apos;&nbsp;&copy;&NotEqualTilde;")).toBe(
      "&<>\"'\u00a0©≂̸"
    );
    expect(decodeHtmlEntities("&#65;&#x42;&#x1F600;&#39;&copy")).toBe("AB😀'©");
    expect(decodeHtmlEntities("&amp;lt;")).toBe("&lt;");
  });
});

describe("parseBandcampReleaseHtml", () => {
  test("parses reordered/single-quoted attributes and normalizes release metadata", () => {
    const html = `<html><head>
      <meta content=${attribute(JSON.stringify({ item_id: 4242, item_type: "t" }), "'")} name='bc-page-properties'>
      <meta property='og:image' content='https://images.example.test/fallback.jpg'>
    </head><body>
      <a class="tag alternate" href="/tag/ambient">Ambient</a>
      <a href="/album/not-the-parent">Recommendation</a>
      <div class='extra' data-tralbum=${tralbumAttribute(releaseFixture(), "'")} id='pagedata'></div>
      <a href=/tag/electronic class=tag>Electronic &amp; Ambient</a>
      <a class=tag href=/tag/ambient>AMBIENT</a>
    </body></html>`;

    expect(parseBandcampReleaseHtml(html, PAGE_URL)).toEqual({
      tralbumType: "t",
      tralbumId: 4242,
      title: "Sanitized Track",
      artist: "Sanitized Artist",
      artUrl: "https://f4.bcbits.com/img/a5150_16.jpg",
      albumUrl: "https://sanitized-artist.bandcamp.com/album/sanitized-parent",
      tags: ["ambient", "electronic & ambient"],
      tracks: [
        {
          id: 9001,
          title: "Sanitized Track",
          artist: "Sanitized Artist",
          trackNumber: 1,
          duration: 123.5,
          streamUrl: "https://cdn.example.test/audio.mp3?token=sanitized",
        },
      ],
    });
  });

  test("supports page properties plus Open Graph metadata without data-tralbum", () => {
    const html = `<html><head>
      <meta name="bc-page-properties" content=${attribute(
        JSON.stringify({ item_type: "a", item_id: 77 })
      )}>
      <meta property="og:title" content="Sanitized &amp; Album, by Sanitized Artist">
      <meta property="og:image" content="https://images.example.test/art.jpg">
    </head><body></body></html>`;

    expect(parseBandcampReleaseHtml(html, "https://sanitized-artist.bandcamp.com/album/a")).toEqual({
      tralbumType: "a",
      tralbumId: 77,
      title: "Sanitized & Album",
      artist: "Sanitized Artist",
      artUrl: "https://images.example.test/art.jpg",
      albumUrl: undefined,
      tags: [],
      tracks: [],
    });
  });

  test("uses JSON-LD inAlbum metadata and ignores arbitrary album links", () => {
    const tralbum = releaseFixture({ album_url: undefined });
    const jsonLd = {
      "@context": "https://schema.org",
      "@type": "MusicRecording",
      name: "Sanitized Track",
      inAlbum: { "@type": "MusicAlbum", "@id": "/album/jsonld-parent" },
    };
    const html = `${releaseHtml(tralbum)}
      <script type="application/ld+json">${JSON.stringify(jsonLd)}</script>
      <a href="/album/recommended">Recommended album</a>`;

    expect(parseBandcampReleaseHtml(html, PAGE_URL).albumUrl).toBe(
      "https://sanitized-artist.bandcamp.com/album/jsonld-parent"
    );
  });

  test("does not invent a parent album when only unrelated links exist", () => {
    const html = `${releaseHtml(releaseFixture({ album_url: undefined }))}
      <a href="/album/recommended">Recommended album</a>`;
    expect(parseBandcampReleaseHtml(html, PAGE_URL).albumUrl).toBeUndefined();
  });

  test("skips non-streamable tracks but preserves strict validation for present track fields", () => {
    const tralbum = releaseFixture({
      trackinfo: [
        { id: 1, title: "Unavailable", track_num: 1, duration: 90, file: null },
        {
          id: 2,
          title: "Available",
          track_num: 2,
          duration: 91,
          artist: "Guest Artist",
          file: { "mp3-128": "https://cdn.example.test/two.mp3" },
        },
      ],
    });

    expect(parseBandcampReleaseHtml(releaseHtml(tralbum), PAGE_URL).tracks).toEqual([
      {
        id: 2,
        title: "Available",
        artist: "Guest Artist",
        trackNumber: 2,
        duration: 91,
        streamUrl: "https://cdn.example.test/two.mp3",
      },
    ]);
  });

  test.each([
    ["unknown item type", releaseFixture({ item_type: "compilation" })],
    ["string item ID", releaseFixture({ id: "4242" })],
    ["numeric title", releaseFixture({ current: { title: 12 } })],
    ["boolean artist", releaseFixture({ artist: false })],
    ["object track list", releaseFixture({ trackinfo: {} })],
    [
      "string track ID",
      releaseFixture({ trackinfo: [{ id: "1", title: "Bad", track_num: 1, duration: 1, file: {} }] }),
    ],
    [
      "string duration",
      releaseFixture({ trackinfo: [{ id: 1, title: "Bad", track_num: 1, duration: "1", file: {} }] }),
    ],
    [
      "invalid stream URL",
      releaseFixture({
        trackinfo: [{ id: 1, title: "Bad", track_num: 1, duration: 1, file: { "mp3-128": 42 } }],
      }),
    ],
  ])("throws BandcampParseError for %s", (_label, tralbum) => {
    expect(() => parseBandcampReleaseHtml(releaseHtml(tralbum), PAGE_URL)).toThrow(BandcampParseError);
  });

  test("rejects malformed structured metadata instead of silently degrading", () => {
    const malformedTralbum = `<html><body><div data-tralbum="{not json}"></div></body></html>`;
    const malformedProperties = `<html><head><meta name="bc-page-properties" content="{oops}"></head></html>`;
    expect(() => parseBandcampReleaseHtml(malformedTralbum, PAGE_URL)).toThrow(BandcampParseError);
    expect(() => parseBandcampReleaseHtml(malformedProperties, PAGE_URL)).toThrow(BandcampParseError);
  });

  test("rejects missing required metadata and conflicting metadata", () => {
    expect(() => parseBandcampReleaseHtml("<html><body>No release</body></html>", PAGE_URL)).toThrow(
      BandcampParseError
    );
    expect(() =>
      parseBandcampReleaseHtml(
        `<html><head><meta name="bc-page-properties" content=${attribute(
          JSON.stringify({ item_type: "a", item_id: 1 })
        )}></head></html>`,
        PAGE_URL
      )
    ).toThrow(BandcampParseError);

    const conflicting = releaseHtml(releaseFixture({ id: 9999 }));
    expect(() => parseBandcampReleaseHtml(conflicting, PAGE_URL)).toThrow(/conflicting item IDs/);
  });

  test.each([
    "https://example.test/album/not-bandcamp",
    "https://sanitized-artist.bandcamp.com/track/wrong-type",
    "javascript:alert(1)",
  ])("rejects invalid parent album metadata: %s", (albumUrl) => {
    expect(() =>
      parseBandcampReleaseHtml(releaseHtml(releaseFixture({ album_url: albumUrl })), PAGE_URL)
    ).toThrow(BandcampParseError);
  });

  test("rejects challenge/blocked pages", () => {
    const challenge = `<html><head><title>Just a moment...</title></head><body>Checking your browser</body></html>`;
    expect(() => parseBandcampReleaseHtml(challenge, PAGE_URL)).toThrow(BandcampParseError);
  });
});

describe("parseBandcampSearchHtml", () => {
  test("parses result nodes with reordered attributes, nested text, and quote variations", () => {
    const html = `<html><body><ul>
      <li class='data-search searchresult extra'>
        <div class='itemtype'>ALBUM</div>
        <div class='heading'><a data-x='1' href='https://one.bandcamp.com/album/one?from=search#art'>One &amp; <span>Two</span></a></div>
        <div class='subhead'>by <span>Artist One</span></div>
        <img alt='art' src='https://images.example.test/one.jpg'>
      </li>
      <li class="data-search searchresult">
        <div class="itemtype">TRACK</div>
        <div class="heading"><a href="//two.bandcamp.com/track/two">Two</a></div>
        <div class="subhead">by Artist Two</div>
      </li>
    </ul></body></html>`;

    expect(parseBandcampSearchHtml(html)).toEqual([
      {
        type: "a",
        title: "One & Two",
        artist: "Artist One",
        url: "https://one.bandcamp.com/album/one",
        artUrl: "https://images.example.test/one.jpg",
        info: "Album",
      },
      {
        type: "t",
        title: "Two",
        artist: "Artist Two",
        url: "https://two.bandcamp.com/track/two",
        artUrl: "",
        info: "Track",
      },
    ]);
  });

  test("returns [] only for valid HTML without result nodes", () => {
    expect(parseBandcampSearchHtml("<html><body><p>No results found.</p></body></html>")).toEqual([]);
    expect(parseBandcampSearchHtml("<ul></ul>")).toEqual([]);
  });

  test("ignores unrelated malformed release metadata on search pages", () => {
    const html = `<html><head>
      <meta name="bc-page-properties" content="{not-json}">
      <script type="application/ld+json">{also-not-json}</script>
    </head><body><ul></ul></body></html>`;
    expect(parseBandcampSearchHtml(html)).toEqual([]);
  });

  test.each([
    [
      "missing type",
      `<li class="searchresult data-search"><div class="heading"><a href="https://a.bandcamp.com/album/a">A</a></div><div class="subhead">by B</div></li>`,
    ],
    [
      "wrong type",
      `<li class="searchresult data-search"><div class="itemtype">COMPILATION</div><div class="heading"><a href="https://a.bandcamp.com/album/a">A</a></div><div class="subhead">by B</div></li>`,
    ],
    [
      "missing artist",
      `<li class="searchresult data-search"><div class="itemtype">ALBUM</div><div class="heading"><a href="https://a.bandcamp.com/album/a">A</a></div></li>`,
    ],
    [
      "mismatched URL type",
      `<li class="searchresult data-search"><div class="itemtype">ALBUM</div><div class="heading"><a href="https://a.bandcamp.com/track/a">A</a></div><div class="subhead">by B</div></li>`,
    ],
  ])("throws for malformed search result: %s", (_label, html) => {
    expect(() => parseBandcampSearchHtml(html)).toThrow(BandcampParseError);
  });

  test("rejects invalid, empty, and challenge responses", () => {
    expect(() => parseBandcampSearchHtml("")).toThrow(BandcampParseError);
    expect(() => parseBandcampSearchHtml("not html")).toThrow(BandcampParseError);
    expect(() =>
      parseBandcampSearchHtml("<html><head><title>Attention Required! | Cloudflare</title></head></html>")
    ).toThrow(BandcampParseError);
  });

  test("does not perform network requests", () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      throw new Error("Network access is forbidden in parser tests");
    }) as unknown as typeof fetch;
    try {
      parseBandcampSearchHtml("<html><body>No results</body></html>");
      parseBandcampReleaseHtml(releaseHtml(releaseFixture()), PAGE_URL);
      expect(calls).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
