import type { SortOrder, SupporterSampleMode } from "./types";
import type { TableSortColumn } from "./tableSort";

export type { TableSortColumn } from "./tableSort";

/** The part of a search that is encoded in the URL and used to key cached results. */
export interface SearchCore {
  url: string;
  sortOrder: SortOrder;
  supporterMode: SupporterSampleMode;
  fanCount: number;
  freshnessCount: number;
  maxResults: number;
  mock: boolean;
}

/** Per-history-entry view state (not encoded in the URL). */
export interface FiltersState {
  query: string;
  tags: string[];
  tagMode: "OR" | "AND";
  minTracks: number | null;
  maxTracks: number | null;
  minSharedBuyers: number;
  /** null keeps the discovery order returned by the server (newest/random). */
  sortCol: TableSortColumn | null;
  sortAsc: boolean;
}

/** Shape stored in history.state for each search entry. */
export interface HistoryState {
  bcSearch: SearchCore;
  filters: FiltersState;
}

export const DEFAULT_SEARCH_CORE: SearchCore = {
  url: "",
  sortOrder: "most_shared",
  supporterMode: "recent",
  fanCount: 15,
  freshnessCount: 30,
  maxResults: 80,
  mock: false,
};

export const DEFAULT_FILTERS: FiltersState = {
  query: "",
  tags: [],
  tagMode: "OR",
  minTracks: null,
  maxTracks: null,
  minSharedBuyers: 1,
  sortCol: "shared",
  sortAsc: false,
};

const FAN_COUNT_CHOICES = [15, 30, 60] as const;
const FRESHNESS_CHOICES = [15, 30, 75, 150] as const;
const MAX_RESULTS_CHOICES = [40, 80, 120, 200] as const;
const MIN_SHARED_CHOICES = [1, 2, 3, 5] as const;
const TABLE_SORT_COLUMNS: readonly TableSortColumn[] = [
  "shared",
  "title",
  "artist",
  "tracks",
  "duration",
];

function pickChoice(value: unknown, choices: readonly number[], fallback: number): number {
  const numeric = typeof value === "number" ? value : Number(value);
  return (choices as readonly number[]).includes(numeric) ? numeric : fallback;
}

function isMockFlag(value: string | null): boolean {
  return value === "1" || value === "true";
}

function normalizeUrl(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

export function normalizeSearchCore(input: Partial<SearchCore> | null | undefined): SearchCore {
  const raw = input ?? {};
  const sortOrder: SortOrder =
    raw.sortOrder === "newest" || raw.sortOrder === "random"
      ? raw.sortOrder
      : DEFAULT_SEARCH_CORE.sortOrder;
  const supporterMode: SupporterSampleMode =
    raw.supporterMode === "random" ? "random" : DEFAULT_SEARCH_CORE.supporterMode;

  return {
    url: normalizeUrl(raw.url),
    sortOrder,
    supporterMode,
    fanCount: pickChoice(raw.fanCount, FAN_COUNT_CHOICES, DEFAULT_SEARCH_CORE.fanCount),
    freshnessCount: pickChoice(
      raw.freshnessCount,
      FRESHNESS_CHOICES,
      DEFAULT_SEARCH_CORE.freshnessCount
    ),
    maxResults: pickChoice(raw.maxResults, MAX_RESULTS_CHOICES, DEFAULT_SEARCH_CORE.maxResults),
    mock: Boolean(raw.mock),
  };
}

/** Builds the shareable query string for a search, omitting default values. */
export function searchCoreToParams(core: SearchCore): URLSearchParams {
  const normalized = normalizeSearchCore(core);
  const params = new URLSearchParams();

  if (normalized.url) params.set("url", normalized.url);
  if (normalized.sortOrder !== DEFAULT_SEARCH_CORE.sortOrder) {
    params.set("sort", normalized.sortOrder);
  }
  if (normalized.supporterMode !== DEFAULT_SEARCH_CORE.supporterMode) {
    params.set("who", normalized.supporterMode);
  }
  if (normalized.fanCount !== DEFAULT_SEARCH_CORE.fanCount) {
    params.set("fans", String(normalized.fanCount));
  }
  if (normalized.freshnessCount !== DEFAULT_SEARCH_CORE.freshnessCount) {
    params.set("fresh", String(normalized.freshnessCount));
  }
  if (normalized.maxResults !== DEFAULT_SEARCH_CORE.maxResults) {
    params.set("max", String(normalized.maxResults));
  }
  if (normalized.mock) params.set("mock", "1");

  return params;
}

/** Parses a deep link; returns null when the URL does not describe a search. */
export function searchCoreFromParams(params: URLSearchParams): SearchCore | null {
  const url = (params.get("url") ?? "").trim();
  const mock = isMockFlag(params.get("mock"));
  if (!url && !mock) return null;

  return normalizeSearchCore({
    url,
    sortOrder: (params.get("sort") as SortOrder | null) ?? undefined,
    supporterMode: (params.get("who") as SupporterSampleMode | null) ?? undefined,
    fanCount: params.get("fans") ? Number(params.get("fans")) : undefined,
    freshnessCount: params.get("fresh") ? Number(params.get("fresh")) : undefined,
    maxResults: params.get("max") ? Number(params.get("max")) : undefined,
    mock,
  });
}

/** Stable cache key for a search. */
export function searchCoreKey(core: SearchCore): string {
  return JSON.stringify(normalizeSearchCore(core));
}

export function sameSearchCore(a: SearchCore, b: SearchCore): boolean {
  return searchCoreKey(a) === searchCoreKey(b);
}

export function normalizeFilters(input: Partial<FiltersState> | null | undefined): FiltersState {
  const raw = input ?? {};
  const tags = Array.isArray(raw.tags)
    ? Array.from(
        new Set(
          raw.tags
            .filter((tag): tag is string => typeof tag === "string")
            .map((tag) => tag.trim())
            .filter(Boolean)
        )
      )
    : [];

  const minTracks =
    typeof raw.minTracks === "number" && Number.isFinite(raw.minTracks) && raw.minTracks > 0
      ? Math.floor(raw.minTracks)
      : null;
  const maxTracks =
    typeof raw.maxTracks === "number" && Number.isFinite(raw.maxTracks) && raw.maxTracks > 0
      ? Math.floor(raw.maxTracks)
      : null;
  // An explicit null is the "server order" sentinel and must survive history
  // round-trips; a missing/invalid value falls back to the shared-buyers sort.
  const sortCol =
    raw.sortCol === null
      ? null
      : TABLE_SORT_COLUMNS.includes(raw.sortCol as TableSortColumn)
        ? (raw.sortCol as TableSortColumn)
        : DEFAULT_FILTERS.sortCol;

  return {
    query: typeof raw.query === "string" ? raw.query : "",
    tags,
    tagMode: raw.tagMode === "AND" ? "AND" : "OR",
    minTracks,
    maxTracks,
    minSharedBuyers: pickChoice(raw.minSharedBuyers, MIN_SHARED_CHOICES, 1),
    sortCol,
    sortAsc: Boolean(raw.sortAsc),
  };
}
