/**
 * Small state machine for the transport UI. Media events arrive in slightly
 * different orders across browsers, so keep the rules pure and testable and let
 * `app.ts` only translate them into DOM/CSS.
 */
export type PlayerPhase = "idle" | "loading" | "buffering" | "playing" | "paused" | "error";

export type PlayerStatusEvent =
  | "load-start"
  | "waiting"
  | "canplay"
  | "playing"
  | "pause"
  | "ended"
  | "error";

export interface PlayerStatusState {
  phase: PlayerPhase;
  /** Whether the control should show a spinner instead of the play glyph. */
  busy: boolean;
}

export const INITIAL_PLAYER_STATUS: PlayerStatusState = Object.freeze({
  phase: "idle",
  busy: false,
});

export function reducePlayerStatus(
  state: PlayerStatusState,
  event: PlayerStatusEvent
): PlayerStatusState {
  switch (event) {
    case "load-start":
      // A new `src` was assigned but no data has arrived yet.
      return { phase: "loading", busy: true };
    case "waiting":
      // Only a stream that was already playing can stall. Before that, the
      // "loading" phase already owns the spinner.
      if (state.phase !== "playing") return state;
      return { phase: "buffering", busy: true };
    case "canplay":
      // Enough data is buffered. Resume "playing" if playback had started
      // (including after a stall), otherwise the player is ready but paused.
      if (state.phase === "idle") return state;
      return {
        phase: state.phase === "playing" || state.phase === "buffering" ? "playing" : "paused",
        busy: false,
      };
    case "playing":
      return { phase: "playing", busy: false };
    case "pause":
      // A pause event can follow a failed load; keep the error visible.
      if (state.phase === "error") return state;
      return { phase: "paused", busy: false };
    case "ended":
      return { phase: "idle", busy: false };
    case "error":
      return { phase: "error", busy: false };
  }
}
