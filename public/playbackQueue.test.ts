import { describe, expect, test } from "bun:test";
import {
  PREFETCH_LEAD_SECONDS,
  findNextTrack,
  shouldPrefetchNext,
  type QueueRelease,
} from "./playbackQueue";

function release(key: string, trackIds: number[]): QueueRelease {
  return {
    key,
    tracks: trackIds.map((id) => ({ id, streamUrl: `https://example.test/${key}/${id}.mp3` })),
  };
}

const album = release("a1", [101, 102, 103]);
const single = release("a2", [201]);
const ep = release("a3", [301, 302]);

describe("findNextTrack", () => {
  test("returns the next track inside a multi-track release", () => {
    const next = findNextTrack([album, single], album, new Map([["a1", 0]]));

    expect(next).toEqual({ releaseKey: "a1", trackIndex: 1, track: album.tracks[1] });
  });

  test("moves to the next table row after the last album track", () => {
    const next = findNextTrack([album, single], album, new Map([["a1", 2]]));

    expect(next).toEqual({ releaseKey: "a2", trackIndex: 0, track: single.tracks[0] });
  });

  test("wraps from the last table row to the first", () => {
    const next = findNextTrack([single, album], album, new Map([["a1", 2]]));

    expect(next).toEqual({ releaseKey: "a2", trackIndex: 0, track: single.tracks[0] });
  });

  test("uses the remembered track of the upcoming release", () => {
    const next = findNextTrack([album, ep], album, new Map([["a1", 2], ["a3", 1]]));

    expect(next).toEqual({ releaseKey: "a3", trackIndex: 1, track: ep.tracks[1] });
  });

  test("starts at the first row when nothing is playing", () => {
    const next = findNextTrack([album, single], null, new Map([["a1", 1]]));

    expect(next).toEqual({ releaseKey: "a1", trackIndex: 1, track: album.tracks[1] });
  });

  test("treats a filtered-out current release as being before row 0", () => {
    const hidden = release("a9", [901]);
    const next = findNextTrack([album, single], hidden, new Map([["a1", 1]]));

    expect(next).toEqual({ releaseKey: "a1", trackIndex: 1, track: album.tracks[1] });
  });

  test("returns null for an empty table or a release without tracks", () => {
    expect(findNextTrack([], album, new Map())).toBeNull();
    expect(findNextTrack([release("empty", [])], null, new Map())).toBeNull();
  });

  test("falls back to the first track when the remembered index is stale", () => {
    const next = findNextTrack([album, single], album, new Map([["a1", 2], ["a2", 99]]));

    expect(next).toEqual({ releaseKey: "a2", trackIndex: 0, track: single.tracks[0] });
  });
});

describe("shouldPrefetchNext", () => {
  test("waits until the current track is near its end", () => {
    expect(shouldPrefetchNext(10, 180)).toBe(false);
    expect(shouldPrefetchNext(180 - PREFETCH_LEAD_SECONDS - 1, 180)).toBe(false);
  });

  test("prefetches inside the lead window, including the boundary", () => {
    expect(shouldPrefetchNext(180 - PREFETCH_LEAD_SECONDS, 180)).toBe(true);
    expect(shouldPrefetchNext(175, 180)).toBe(true);
  });

  test("prefetches immediately when the duration is unknown", () => {
    expect(shouldPrefetchNext(0, 0)).toBe(true);
    expect(shouldPrefetchNext(5, Number.NaN)).toBe(true);
    expect(shouldPrefetchNext(5, Number.POSITIVE_INFINITY)).toBe(true);
  });

  test("ignores invalid playback positions", () => {
    expect(shouldPrefetchNext(Number.NaN, 180)).toBe(false);
    expect(shouldPrefetchNext(-1, 180)).toBe(false);
  });

  test("supports a custom lead time", () => {
    expect(shouldPrefetchNext(80, 100, 10)).toBe(false);
    expect(shouldPrefetchNext(95, 100, 10)).toBe(true);
  });
});
