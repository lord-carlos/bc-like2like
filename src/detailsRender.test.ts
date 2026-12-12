import { describe, expect, test } from "bun:test";
import {
  detailsRequireReconcile,
  mergeReleaseDetails,
  releasesNeedingDetails,
  summarizeDetailsProgress,
  type DetailsRenderContext,
} from "./detailsRender";
import type { DiscoveredRelease, ReleaseDetails, TrackItem } from "./types";

const baseContext: DetailsRenderContext = {
  query: "",
  tags: [],
  minTracks: null,
  maxTracks: null,
  sortColumn: null,
};

const featuredTrack: TrackItem = {
  id: 1,
  title: "Featured",
  trackNumber: 1,
  duration: 120,
  streamUrl: "/audio/1",
};

function release(overrides: Partial<DiscoveredRelease> = {}): DiscoveredRelease {
  return {
    key: "a1",
    tralbumId: 1,
    tralbumType: "a",
    itemType: "album",
    title: "Release",
    artist: "Artist",
    bandUrl: "https://artist.bandcamp.com",
    itemUrl: "https://artist.bandcamp.com/album/release",
    artUrl: "",
    thumbUrl: "",
    numStreamableTracks: 1,
    alsoCollectedCount: 0,
    sharedSupportersCount: 1,
    sharedSupporters: [],
    latestPurchaseTimestamp: 0,
    latestPurchaseDate: "",
    featuredTrack,
    tracks: [featuredTrack],
    tags: [],
    detailsLoaded: false,
    ...overrides,
  };
}

describe("detailsRequireReconcile", () => {
  test("keeps the common unfiltered/server-ordered path on targeted updates", () => {
    expect(detailsRequireReconcile(baseContext)).toBe(false);
  });

  test("allows non-details-dependent sorts to stay on targeted updates", () => {
    expect(detailsRequireReconcile({ ...baseContext, sortColumn: "shared" })).toBe(false);
    expect(detailsRequireReconcile({ ...baseContext, sortColumn: "title" })).toBe(false);
    expect(detailsRequireReconcile({ ...baseContext, sortColumn: "artist" })).toBe(false);
  });

  test("reconciles when sorting by details-dependent columns", () => {
    expect(detailsRequireReconcile({ ...baseContext, sortColumn: "tracks" })).toBe(true);
    expect(detailsRequireReconcile({ ...baseContext, sortColumn: "duration" })).toBe(true);
  });

  test("reconciles when filters depend on tags, track counts, or track text", () => {
    expect(detailsRequireReconcile({ ...baseContext, tags: ["ambient"] })).toBe(true);
    expect(detailsRequireReconcile({ ...baseContext, minTracks: 2 })).toBe(true);
    expect(detailsRequireReconcile({ ...baseContext, maxTracks: 5 })).toBe(true);
    expect(detailsRequireReconcile({ ...baseContext, query: "track name" })).toBe(true);
    expect(detailsRequireReconcile({ ...baseContext, query: "   " })).toBe(false);
  });
});

describe("releasesNeedingDetails", () => {
  test("returns only releases that have not loaded details yet", () => {
    const pending = release({ key: "a1" });
    const loaded = release({ key: "a2", detailsLoaded: true });

    expect(releasesNeedingDetails([pending, loaded])).toEqual([pending]);
  });
});

describe("summarizeDetailsProgress", () => {
  test("counts loaded and pending releases", () => {
    const releases = [
      release({ key: "a1", detailsLoaded: true }),
      release({ key: "a2", detailsLoaded: false }),
      release({ key: "a3", detailsLoaded: false }),
    ];

    expect(summarizeDetailsProgress(releases)).toEqual({
      total: 3,
      loaded: 1,
      pending: 2,
    });
  });

  test("reports no pending work after a complete load", () => {
    const releases = [
      release({ key: "a1", detailsLoaded: true }),
      release({ key: "a2", detailsLoaded: true }),
    ];

    expect(summarizeDetailsProgress(releases)).toEqual({
      total: 2,
      loaded: 2,
      pending: 0,
    });
  });

  test("handles an empty result set", () => {
    expect(summarizeDetailsProgress([])).toEqual({ total: 0, loaded: 0, pending: 0 });
  });
});

describe("mergeReleaseDetails", () => {
  test("updates tags, tracks, and track count, then marks the release loaded", () => {
    const rel = release();
    const details: ReleaseDetails = {
      key: rel.key,
      tags: ["ambient", "drone"],
      tracks: [
        { ...featuredTrack, id: 2, title: "Second", trackNumber: 2, duration: 300 },
      ],
      numStreamableTracks: 2,
    };

    mergeReleaseDetails(rel, details);

    expect(rel.tags).toEqual(["ambient", "drone"]);
    expect(rel.tracks).toHaveLength(1);
    expect(rel.tracks[0].title).toBe("Second");
    expect(rel.numStreamableTracks).toBe(2);
    expect(rel.detailsLoaded).toBe(true);
  });

  test("keeps the discovered featured track when details have no tracks", () => {
    const rel = release();

    mergeReleaseDetails(rel, { key: rel.key, tags: ["ambient"], tracks: [] });

    expect(rel.tracks).toEqual([featuredTrack]);
    expect(rel.detailsLoaded).toBe(true);
  });

  test("keeps a release pending when no details entry came back", () => {
    const rel = release();

    expect(mergeReleaseDetails(rel, undefined)).toBe(false);
    expect(rel.detailsLoaded).toBe(false);
    expect(rel.tracks).toEqual([featuredTrack]);
  });
});
