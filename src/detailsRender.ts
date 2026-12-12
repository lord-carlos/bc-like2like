import type { DiscoveredRelease, ReleaseDetails } from "./types";
import type { TableSortColumn } from "./tableSort";

/**
 * The active filter/sort state that decides whether a newly-arrived details
 * batch can be painted into the existing rows or needs a full table reconcile.
 */
export interface DetailsRenderContext {
  query: string;
  tags: readonly string[];
  minTracks: number | null;
  maxTracks: number | null;
  sortColumn: TableSortColumn | null;
}

/**
 * Details provide tags, full tracklists, and track counts/durations. A batch
 * can change table membership through tag/track/text filters, or row order
 * through the tracks/duration columns. In those cases a (throttled) full
 * reconcile is required; otherwise only the affected rows need repainting.
 */
export function detailsRequireReconcile(context: DetailsRenderContext): boolean {
  return (
    context.query.trim() !== "" ||
    context.tags.length > 0 ||
    context.minTracks !== null ||
    context.maxTracks !== null ||
    context.sortColumn === "tracks" ||
    context.sortColumn === "duration"
  );
}

/** Releases that still need a `/api/details` request, including retries. */
export function releasesNeedingDetails<T extends { detailsLoaded: boolean }>(
  releases: readonly T[]
): T[] {
  return releases.filter((release) => !release.detailsLoaded);
}

export interface DetailsProgressSummary {
  total: number;
  loaded: number;
  pending: number;
}

/**
 * Snapshot how much details work is complete. The UI uses `pending` both for
 * progress labels and to decide whether a stopped load still needs a Retry
 * action (for example after a superseding search failed).
 */
export function summarizeDetailsProgress<T extends { detailsLoaded: boolean }>(
  releases: readonly T[]
): DetailsProgressSummary {
  let loaded = 0;
  for (const release of releases) {
    if (release.detailsLoaded) loaded++;
  }
  return { total: releases.length, loaded, pending: releases.length - loaded };
}

/**
 * Merge one `/api/details` entry into a discovered release. Empty track lists
 * are ignored so the featured track returned by `/api/explore` survives.
 */
export function mergeReleaseDetails(
  release: DiscoveredRelease,
  details: ReleaseDetails | undefined
): boolean {
  if (!details) return false;

  release.tags = details.tags || [];
  if (Array.isArray(details.tracks) && details.tracks.length > 0) {
    release.tracks = details.tracks;
  }
  if (details.numStreamableTracks) {
    release.numStreamableTracks = details.numStreamableTracks;
  }
  release.detailsLoaded = true;
  return true;
}
