import { describe, expect, test } from "bun:test";
import {
  defaultTableSortFor,
  isNonDefaultTableSort,
  sortReleasesForTable,
  type SortableRelease,
  type TableSortState,
} from "./tableSort";

interface Row extends SortableRelease {
  key: string;
  duration: number;
}

function row(
  key: string,
  shared: number,
  alsoCollected: number,
  overrides: Partial<Omit<Row, "key" | "sharedSupportersCount" | "alsoCollectedCount">> = {}
): Row {
  return {
    key,
    sharedSupportersCount: shared,
    alsoCollectedCount: alsoCollected,
    title: `Title ${key}`,
    artist: `Artist ${key}`,
    numStreamableTracks: 1,
    duration: 60,
    ...overrides,
  };
}

function keys(rows: Row[]): string[] {
  return rows.map((release) => release.key);
}

describe("defaultTableSortFor", () => {
  test("maps most_shared to the shared-buyers descending sort", () => {
    expect(defaultTableSortFor("most_shared")).toEqual({
      column: "shared",
      ascending: false,
    });
  });

  test("keeps server order for newest and random discovery", () => {
    expect(defaultTableSortFor("newest")).toEqual({ column: null, ascending: false });
    expect(defaultTableSortFor("random")).toEqual({ column: null, ascending: false });
  });
});

describe("isNonDefaultTableSort", () => {
  test("treats the default sort for each discovery mode as inactive", () => {
    expect(isNonDefaultTableSort(defaultTableSortFor("most_shared"), "most_shared")).toBe(
      false
    );
    expect(isNonDefaultTableSort(defaultTableSortFor("newest"), "newest")).toBe(false);
    expect(isNonDefaultTableSort(defaultTableSortFor("random"), "random")).toBe(false);
  });

  test("detects a user-chosen column on newest and random searches", () => {
    expect(isNonDefaultTableSort({ column: "title", ascending: true }, "newest")).toBe(
      true
    );
    expect(isNonDefaultTableSort({ column: "shared", ascending: false }, "random")).toBe(
      true
    );
  });

  test("compares direction when the column matches the default", () => {
    expect(
      isNonDefaultTableSort({ column: "shared", ascending: false }, "most_shared")
    ).toBe(false);
    expect(
      isNonDefaultTableSort({ column: "shared", ascending: true }, "most_shared")
    ).toBe(true);
  });

  test("ignores direction while the column is null", () => {
    expect(isNonDefaultTableSort({ column: null, ascending: true }, "newest")).toBe(
      false
    );
    expect(isNonDefaultTableSort({ column: null, ascending: true }, "random")).toBe(
      false
    );
  });

  test("treats dropping the default shared column as non-default", () => {
    expect(isNonDefaultTableSort({ column: null, ascending: true }, "most_shared")).toBe(
      true
    );
  });
});

describe("sortReleasesForTable", () => {
  const serverOrdered = [
    row("a", 1, 5),
    row("b", 5, 1),
    row("c", 3, 9),
  ];

  test("preserves server order when no column is active", () => {
    const newest = sortReleasesForTable(serverOrdered, defaultTableSortFor("newest"));
    const random = sortReleasesForTable(serverOrdered, defaultTableSortFor("random"));

    expect(keys(newest)).toEqual(["a", "b", "c"]);
    expect(keys(random)).toEqual(["a", "b", "c"]);
    expect(keys(serverOrdered)).toEqual(["a", "b", "c"]);
    expect(newest).not.toBe(serverOrdered);
  });

  test("sorts by shared buyers and uses collected count as a tie-breaker", () => {
    const rows = [
      row("a", 2, 5),
      row("b", 5, 1),
      row("c", 2, 9),
      row("d", 5, 7),
    ];

    const descending = sortReleasesForTable(rows, {
      column: "shared",
      ascending: false,
    });
    const ascending = sortReleasesForTable(rows, { column: "shared", ascending: true });

    expect(keys(descending)).toEqual(["d", "b", "c", "a"]);
    expect(keys(ascending)).toEqual(["a", "c", "b", "d"]);
    expect(keys(rows)).toEqual(["a", "b", "c", "d"]);
  });

  test("sorts text, track-count, and duration columns in both directions", () => {
    const rows = [
      row("a", 1, 1, { title: "Beta", artist: "Zed", numStreamableTracks: 3, duration: 120 }),
      row("b", 1, 1, { title: "Alpha", artist: "Yan", numStreamableTracks: 1, duration: 30 }),
      row("c", 1, 1, { title: "Gamma", artist: "Xia", numStreamableTracks: 2, duration: 75 }),
    ];

    const sorted = (sort: TableSortState) =>
      keys(
        sortReleasesForTable(rows, sort, (release) => release.duration)
      );

    expect(sorted({ column: "title", ascending: true })).toEqual(["b", "a", "c"]);
    expect(sorted({ column: "artist", ascending: false })).toEqual(["a", "b", "c"]);
    expect(sorted({ column: "tracks", ascending: true })).toEqual(["b", "c", "a"]);
    expect(sorted({ column: "duration", ascending: false })).toEqual(["a", "c", "b"]);
  });
});
