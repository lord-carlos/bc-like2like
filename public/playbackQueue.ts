/**
 * Shared "what plays next" logic for the Next button, auto-advance on `ended`,
 * and next-track prefetching. Keeping it pure ensures the hidden prefetch
 * element always warms the same stream the player will actually load.
 */
export interface QueueTrack {
  id: number;
  streamUrl: string;
}

export interface QueueRelease {
  key: string;
  tracks: readonly QueueTrack[];
}

export interface NextTrackSelection {
  releaseKey: string;
  trackIndex: number;
  track: QueueTrack;
}

/** How close to the end of a track we start buffering the next one. */
export const PREFETCH_LEAD_SECONDS = 30;

export function findNextTrack(
  tableReleases: readonly QueueRelease[],
  currentRelease: QueueRelease | null,
  activeTrackIndexByRelease: ReadonlyMap<string, number>
): NextTrackSelection | null {
  if (tableReleases.length === 0) return null;

  // 1. Continue inside the current album before moving down the table.
  if (currentRelease && currentRelease.tracks.length > 1) {
    const currentIndex = activeTrackIndexByRelease.get(currentRelease.key) ?? 0;
    const nextIndex = currentIndex + 1;
    const nextTrack = currentRelease.tracks[nextIndex];
    if (nextTrack) {
      return {
        releaseKey: currentRelease.key,
        trackIndex: nextIndex,
        track: nextTrack,
      };
    }
  }

  // 2. Advance one row in the visible table, wrapping at the end. A release
  // that is no longer visible (filters changed) behaves like "before row 0".
  const currentTableIndex = currentRelease
    ? tableReleases.findIndex((release) => release.key === currentRelease.key)
    : -1;
  const nextTableIndex =
    currentTableIndex + 1 >= tableReleases.length ? 0 : currentTableIndex + 1;
  const nextRelease = tableReleases[nextTableIndex];
  const rememberedIndex = activeTrackIndexByRelease.get(nextRelease.key) ?? 0;
  const trackIndex = nextRelease.tracks[rememberedIndex] ? rememberedIndex : 0;
  const track = nextRelease.tracks[trackIndex];
  if (!track) return null;

  return { releaseKey: nextRelease.key, trackIndex, track };
}

/** True once the current track is close enough to the end to prefetch. */
export function shouldPrefetchNext(
  currentTime: number,
  duration: number,
  leadSeconds = PREFETCH_LEAD_SECONDS
): boolean {
  const lead = Number.isFinite(leadSeconds) && leadSeconds > 0 ? leadSeconds : PREFETCH_LEAD_SECONDS;

  // Unknown duration (common while a stream is still loading): start early so
  // the transition is still fast, since there is no reliable countdown.
  if (!Number.isFinite(duration) || duration <= 0) return true;

  if (!Number.isFinite(currentTime) || currentTime < 0) return false;
  return duration - currentTime <= lead;
}
