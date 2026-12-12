import { describe, expect, test } from "bun:test";
import {
  canonicalizeBandcampUrl,
  dedupeDetailItems,
  fanCollectionDepth,
  fanCollectionIsComplete,
} from "./bandcampCachePolicy";

describe("Bandcamp cache policy", () => {
  test("canonicalizes fragments, default ports, host case, and tracking parameters", () => {
    expect(
      canonicalizeBandcampUrl(
        "https://ARTIST.bandcamp.com:443/album/example?utm_source=search&from=search&page=2#tracks"
      )
    ).toBe("https://artist.bandcamp.com/album/example?page=2");
  });

  test("preserves meaningful query parameters", () => {
    expect(
      canonicalizeBandcampUrl("https://artist.bandcamp.com/track/example?version=deluxe")
    ).toBe("https://artist.bandcamp.com/track/example?version=deluxe");
  });

  test("records actual returned fan depth rather than requested depth", () => {
    expect(fanCollectionDepth({ items: [{}, {}] }, 50)).toBe(2);
    expect(fanCollectionDepth({ items: [] }, 50)).toBe(0);
    expect(fanCollectionDepth(null, 50)).toBe(0);
  });

  test("distinguishes exhausted collections from partial responses", () => {
    expect(fanCollectionIsComplete({ items: [{}, {}] }, 50)).toBe(true);
    expect(fanCollectionIsComplete({ items: [{}, {}] }, 2)).toBe(false);
    expect(fanCollectionIsComplete({ items: [{}], has_more: true }, 50)).toBe(false);
  });

  test("deduplicates detail aliases and prefers a usable URL", () => {
    expect(
      dedupeDetailItems([
        { key: "a1", itemUrl: "" },
        { key: "a1", itemUrl: "https://artist.bandcamp.com/album/one" },
        { key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" },
      ])
    ).toEqual([
      { key: "a1", itemUrl: "https://artist.bandcamp.com/album/one" },
      { key: "a2", itemUrl: "https://artist.bandcamp.com/album/two" },
    ]);
  });
});
