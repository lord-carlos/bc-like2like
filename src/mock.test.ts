import { describe, expect, test } from "bun:test";
import {
  buildMockDetailsResponse,
  buildMockExploreResponse,
  buildMockSearchResults,
  generateMockWavAudio,
} from "./mock";

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

describe("buildMockExploreResponse", () => {
  test("returns a mock seed and releases ordered by shared supporters", () => {
    const response = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
    });

    expect(response.mockMode).toBe(true);
    expect(response.seed.url).toBe("https://seed.bandcamp.com/album/seed");
    expect(response.seed.sampledSupportersCount).toBe(30);
    expect(response.releases.length).toBeGreaterThan(0);

    const sharedCounts = response.releases.map((release) => release.sharedSupportersCount);
    expect(sharedCounts).toEqual([...sharedCounts].sort((a, b) => b - a));

    for (const release of response.releases) {
      expect(release.detailsLoaded).toBe(false);
      expect(release.tags).toEqual([]);
      expect(release.tracks).toHaveLength(1);
      expect(release.featuredTrack).not.toBeNull();
      expect(release.featuredTrack!.streamUrl).toContain("/api/mock-audio");
      expect(release.artUrl.startsWith("data:image/svg+xml")).toBe(true);
      expect(release.thumbUrl).toBe(release.artUrl);
    }
  });

  test("honors the newest sort order and the maxResults cap", () => {
    const newest = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
      sortOrder: "newest",
    });
    const timestamps = newest.releases.map((release) => release.latestPurchaseTimestamp);
    expect(timestamps).toEqual([...timestamps].sort((a, b) => b - a));

    const capped = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
      maxResults: 3,
    });
    expect(capped.releases).toHaveLength(3);
  });

  test("uses the requested fan sample size and keeps the same releases when shuffled", () => {
    const sampled = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
      fanCount: 15,
    });
    expect(sampled.seed.sampledSupportersCount).toBe(15);

    const ordered = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
      sortOrder: "most_shared",
    });
    const shuffled = buildMockExploreResponse({
      url: "https://seed.bandcamp.com/album/seed",
      sortOrder: "random",
    });
    const keys = (response: ReturnType<typeof buildMockExploreResponse>) =>
      response.releases.map((release) => release.key).sort();

    expect(keys(shuffled)).toEqual(keys(ordered));
  });
});

describe("buildMockDetailsResponse", () => {
  test("returns catalog details for known keys and a safe fallback for unknown keys", () => {
    const response = buildMockDetailsResponse({
      items: [
        { key: "a900101", itemUrl: "" },
        { key: "a123", itemUrl: "" },
        { key: "not-a-key", itemUrl: "" },
      ],
    });

    expect(response.mockMode).toBe(true);
    expect(response.details.a900101.tags).toContain("dub techno");
    expect(response.details.a900101.tracks).toHaveLength(4);
    expect(response.details.a900101.numStreamableTracks).toBe(4);
    expect(response.details.a123).toEqual({
      key: "a123",
      tags: ["electronic", "experimental"],
      tracks: [],
    });
    expect(response.details["not-a-key"]).toBeUndefined();
  });

  test("caps the number of hydrated releases at 20", () => {
    const items = Array.from({ length: 25 }, (_, index) => ({
      key: `a${900200 + index}`,
      itemUrl: "",
    }));

    const response = buildMockDetailsResponse({ items });
    expect(Object.keys(response.details)).toHaveLength(20);
  });
});

describe("buildMockSearchResults", () => {
  test("matches titles, artists, and tags case-insensitively", () => {
    expect(buildMockSearchResults("")).toHaveLength(6);

    const byTag = buildMockSearchResults("DUB TECHNO");
    expect(byTag.map((result) => result.title)).toContain("Subterranean Flora EP");

    const byArtist = buildMockSearchResults("vespera");
    expect(byArtist).toHaveLength(1);
    expect(byArtist[0]).toMatchObject({
      type: "a",
      title: "Low Orbit Telemetry",
      info: "Album • 6 tracks",
    });

    expect(buildMockSearchResults("no-such-release")).toEqual([]);
  });
});

describe("generateMockWavAudio", () => {
  test("writes a valid PCM WAV header with a matching data chunk", () => {
    const wav = generateMockWavAudio(10, 110, 120);
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);

    expect(ascii(wav, 0, 4)).toBe("RIFF");
    expect(ascii(wav, 8, 4)).toBe("WAVE");
    expect(ascii(wav, 12, 4)).toBe("fmt ");
    expect(ascii(wav, 36, 4)).toBe("data");
    expect(view.getUint16(20, true)).toBe(1); // PCM
    expect(view.getUint16(22, true)).toBe(1); // mono
    expect(view.getUint32(24, true)).toBe(8000); // sample rate
    expect(view.getUint16(34, true)).toBe(16); // bits per sample

    const dataBytes = view.getUint32(40, true);
    expect(dataBytes).toBe(8000 * 10 * 2);
    expect(wav.byteLength).toBe(44 + dataBytes);
    expect(view.getUint32(4, true)).toBe(wav.byteLength - 8);
    expect(wav.subarray(44).some((byte) => byte !== 0)).toBe(true);
  });

  test("clamps durations to the supported 10-120 second range", () => {
    expect(generateMockWavAudio(1).byteLength).toBe(44 + 8000 * 10 * 2);
    expect(generateMockWavAudio(500).byteLength).toBe(44 + 8000 * 120 * 2);
  });
});
