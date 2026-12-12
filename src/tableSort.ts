import type { SortOrder } from "./types";

export type TableSortColumn = "shared" | "title" | "artist" | "tracks" | "duration";

/**
 * Table ordering state.
 *
 * `column: null` means "keep the order the server returned". The server already
 * applies `newest` and `random` discovery ordering, so the frontend must not
 * re-sort those results until the user explicitly picks a sortable column.
 */
export interface TableSortState {
  column: TableSortColumn | null;
  ascending: boolean;
}

/** Column sort equivalent to the server's `most_shared` ordering. */
export const SHARED_SORT: TableSortState = { column: "shared", ascending: false };

/** Preserve whatever order the API returned. */
export const SERVER_ORDER: TableSortState = { column: null, ascending: false };

/** The initial table sort for a new search, before the user clicks a column. */
export function defaultTableSortFor(sortOrder: SortOrder): TableSortState {
  return sortOrder === "most_shared" ? SHARED_SORT : SERVER_ORDER;
}

/**
 * Whether `sort` overrides the default order for the given discovery mode.
 *
 * A non-default sort counts as a user-applied filter because resetting it
 * restores the server's discovery order. Direction only matters for an active
 * column; `column: null` always means "keep server order" regardless of the
 * stale ascending flag it may carry.
 */
export function isNonDefaultTableSort(
  sort: TableSortState,
  sortOrder: SortOrder
): boolean {
  const defaultSort = defaultTableSortFor(sortOrder);
  if (sort.column !== defaultSort.column) return true;
  if (sort.column === null) return false;
  return sort.ascending !== defaultSort.ascending;
}

/** The subset of a discovered release needed to sort the results table. */
export interface SortableRelease {
  sharedSupportersCount: number;
  alsoCollectedCount: number;
  title: string;
  artist: string;
  numStreamableTracks: number;
}

/**
 * Orders releases for the results table. Returns a new array and leaves the
 * input untouched. When `sort.column` is null the server/default order is
 * preserved as-is.
 */
export function sortReleasesForTable<T extends SortableRelease>(
  releases: readonly T[],
  sort: TableSortState,
  durationOf: (release: T) => number = () => 0
): T[] {
  if (sort.column === null) return [...releases];

  const column = sort.column;
  const direction = sort.ascending ? 1 : -1;

  return [...releases].sort(
    (a, b) => direction * compareReleases(a, b, column, durationOf)
  );
}

function compareReleases<T extends SortableRelease>(
  a: T,
  b: T,
  column: TableSortColumn,
  durationOf: (release: T) => number
): number {
  switch (column) {
    case "shared":
      return (
        a.sharedSupportersCount - b.sharedSupportersCount ||
        a.alsoCollectedCount - b.alsoCollectedCount
      );
    case "title":
      return a.title.localeCompare(b.title);
    case "artist":
      return a.artist.localeCompare(b.artist);
    case "tracks":
      return a.numStreamableTracks - b.numStreamableTracks;
    case "duration":
      return durationOf(a) - durationOf(b);
  }
}
