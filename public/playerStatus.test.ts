import { describe, expect, test } from "bun:test";
import {
  INITIAL_PLAYER_STATUS,
  reducePlayerStatus,
  type PlayerStatusEvent,
  type PlayerStatusState,
} from "./playerStatus";

function run(events: PlayerStatusEvent[]): PlayerStatusState {
  return events.reduce(reducePlayerStatus, INITIAL_PLAYER_STATUS);
}

describe("reducePlayerStatus", () => {
  test("starts idle and idle events do not claim buffering", () => {
    expect(INITIAL_PLAYER_STATUS).toEqual({ phase: "idle", busy: false });
    expect(run(["waiting"])).toEqual({ phase: "idle", busy: false });
    expect(run(["canplay"])).toEqual({ phase: "idle", busy: false });
  });

  test("shows a spinner while a new track loads", () => {
    expect(run(["load-start"])).toEqual({ phase: "loading", busy: true });
  });

  test("shows a spinner when playback stalls mid-track", () => {
    const state = run(["load-start", "playing", "waiting"]);
    expect(state).toEqual({ phase: "buffering", busy: true });
  });

  test("keeps loading when a waiting event arrives before playback starts", () => {
    expect(run(["load-start", "waiting"])).toEqual({ phase: "loading", busy: true });
  });

  test("clears the spinner once enough data is buffered", () => {
    expect(run(["load-start", "canplay"])).toEqual({ phase: "paused", busy: false });
    expect(run(["load-start", "playing", "waiting", "canplay"])).toEqual({
      phase: "playing",
      busy: false,
    });
  });

  test("tracks the playing and paused phases", () => {
    expect(run(["load-start", "playing"])).toEqual({ phase: "playing", busy: false });
    expect(run(["load-start", "playing", "pause"])).toEqual({ phase: "paused", busy: false });
  });

  test("clears the spinner on pause even while buffering", () => {
    expect(run(["load-start", "playing", "waiting", "pause"])).toEqual({
      phase: "paused",
      busy: false,
    });
  });

  test("returns to idle when the track ends", () => {
    expect(run(["load-start", "playing", "ended"])).toEqual({ phase: "idle", busy: false });
  });

  test("keeps the error phase through a following pause", () => {
    expect(run(["load-start", "error"])).toEqual({ phase: "error", busy: false });
    expect(run(["load-start", "error", "pause"])).toEqual({ phase: "error", busy: false });
  });

  test("never mutates the previous state", () => {
    const playing = run(["load-start", "playing"]);
    const waiting = reducePlayerStatus(playing, "waiting");
    expect(playing).toEqual({ phase: "playing", busy: false });
    expect(waiting).not.toBe(playing);
  });

  test("only loading and buffering are busy", () => {
    const events: PlayerStatusEvent[] = [
      "load-start",
      "waiting",
      "canplay",
      "playing",
      "pause",
      "ended",
      "error",
    ];
    for (const event of events) {
      const state = run(event === "load-start" ? [event] : ["load-start", event]);
      expect(state.busy).toBe(event === "load-start" || event === "waiting");
    }
  });
});
