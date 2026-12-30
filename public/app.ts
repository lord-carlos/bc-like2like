import { apiFetch, formatApiError, isAbortError, type ApiRetryEvent } from "./apiClient";
import { loadAppConfig, resolveMockState } from "./appConfig";
import { INITIAL_PLAYER_STATUS, reducePlayerStatus, type PlayerStatusEvent } from "./playerStatus";
import { findNextTrack, shouldPrefetchNext } from "./playbackQueue";
import { ScreenWakeLock } from "./wakeLock";
import type {
  DetailsResponse,
  DiscoveredRelease,
  ExploreRequest,
  ExploreResponse,
  SearchResultItem,
  SeedInfo,
  SortOrder,
  SupporterSampleMode,
  TrackItem,
} from "../src/types";
import {
  DEFAULT_FILTERS,
  DEFAULT_SEARCH_CORE,
  normalizeFilters,
  normalizeSearchCore,
  sameSearchCore,
  searchCoreFromParams,
  searchCoreKey,
  searchCoreToParams,
  type FiltersState,
  type HistoryState,
  type SearchCore,
} from "../src/searchState";
import {
  defaultTableSortFor,
  isNonDefaultTableSort,
  sortReleasesForTable,
  type TableSortColumn,
  type TableSortState,
} from "../src/tableSort";
import {
  detailsRequireReconcile,
  mergeReleaseDetails,
  releasesNeedingDetails,
  summarizeDetailsProgress,
  type DetailsRenderContext,
} from "../src/detailsRender";

// --- Application State ---
let allReleases: DiscoveredRelease[] = [];
let filteredReleases: DiscoveredRelease[] = [];
let currentSeed: SeedInfo | null = null;
let isMockMode = false;

// The results table is a fixed set of rows per search (at most 200). Keep the
// built rows around so filtering only toggles visibility and sorting reorders
// existing nodes instead of reparsing the whole table.
const releaseIndex = new Map<string, DiscoveredRelease>();
const releaseRowElements = new Map<string, HTMLTableRowElement>();
const releaseDrawerElements = new Map<string, HTMLTableRowElement>();
let renderedRowOrderKey = "";
let noResultsRowElement: HTMLTableRowElement | null = null;

function indexReleases(releases: readonly DiscoveredRelease[]) {
  releaseIndex.clear();
  for (const rel of releases) releaseIndex.set(rel.key, rel);
}

function releaseFor(key: string): DiscoveredRelease | undefined {
  return releaseIndex.get(key);
}

/** A cheap stable signature of the table's DOM order. */
function rowOrderKey(releases: readonly DiscoveredRelease[]): string {
  return releases.map((rel) => rel.key).join("\n");
}

// Active playback state
let playingReleaseKey: string | null = null;
let playingTrackId: number | null = null;
// Remembers which track index is selected per release (default 0 = featured track)
const activeTrackIndexByRelease = new Map<string, number>();
// Which album rows have their full tracklist drawer expanded
const expandedAlbumKeys = new Set<string>();

// Saved Crate (Marked Releases) stored in localStorage
interface MarkedItem {
  key: string;
  title: string;
  artist: string;
  itemUrl: string;
  artUrl: string;
}
const CRATE_STORAGE_KEY = "bc_like2like_marked_crate";
const markedCrate = new Map<string, MarkedItem>();

function loadCrateFromStorage() {
  try {
    const raw = localStorage.getItem(CRATE_STORAGE_KEY);
    if (!raw) return;
    const arr = JSON.parse(raw) as MarkedItem[];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (item?.key && safeLinkUrl(item.itemUrl) !== "#") {
          markedCrate.set(item.key, {
            ...item,
            itemUrl: safeLinkUrl(item.itemUrl),
            artUrl: safeImageUrl(item.artUrl),
          });
        }
      }
    }
  } catch {
    // ignore storage errors
  }
}

function saveCrateToStorage() {
  try {
    localStorage.setItem(CRATE_STORAGE_KEY, JSON.stringify(Array.from(markedCrate.values())));
  } catch {
    // ignore storage errors
  }
}

// Filter & Sort State
const selectedTags = new Set<string>();
let tagMatchMode: "OR" | "AND" = "OR";
let searchQueryText = "";
let minTracksFilter: number | null = null;
let maxTracksFilter: number | null = null;
let minSharedBuyers = 1;

// `column: null` means the table keeps the server's discovery order.
let tableSort: TableSortState = defaultTableSortFor(DEFAULT_SEARCH_CORE.sortOrder);

// Progressive background details cancellation token
let detailsLoadGeneration = 0;
// Which generation currently owns the details loader. A stopped/failed or
// superseded load leaves this pointing at an older generation so rows can show
// "not loaded" instead of a permanently spinning "loading..." hint.
let detailsLoadingGeneration: number | null = null;

// A failed details batch leaves the rest of the tags/tracklists unloaded. Keep
// the captured generation and mode so Retry continues only the remaining work
// and cannot restart a stale search.
interface DetailsRetryState {
  generation: number;
  mockMode: boolean;
}
let detailsRetryState: DetailsRetryState | null = null;

// In-flight explore/details requests. A new search, cached restoration, or
// empty-state transition aborts the previous pair so stale responses cannot
// populate the table.
let exploreAbortController: AbortController | null = null;
let detailsAbortController: AbortController | null = null;

// Bound both stages so a stuck upstream request cannot leave the UI loading
// forever. apiFetch applies the timeout to each attempt and still retries.
const EXPLORE_TIMEOUT_MS = 60_000;
const DETAILS_TIMEOUT_MS = 30_000;

/** Starts a new request generation and cancels anything still in flight. */
function beginRequestGeneration(): number {
  detailsLoadGeneration++;
  exploreAbortController?.abort();
  exploreAbortController = null;
  detailsAbortController?.abort();
  detailsAbortController = null;
  hideDetailsRetry();
  return detailsLoadGeneration;
}

// True once the initial page has started a search, so a late /api/config
// response cannot replace it with the mock demo.
let hasStartedSearch = false;

// Search history: cached responses per search plus the active search core.
const MAX_CACHED_SEARCH_RESULTS = 20;
const searchResultCache = new Map<string, ExploreResponse>();
let currentSearchCore: SearchCore | null = null;
// The search whose results are actually painted on screen. If a new explore
// fails, this remains the source of truth for Retry details (especially mock).
let visibleSearchCore: SearchCore | null = null;

function getCachedSearchResult(key: string): ExploreResponse | undefined {
  const cached = searchResultCache.get(key);
  if (cached === undefined) return undefined;
  // Refresh insertion order so the hottest searches survive eviction.
  searchResultCache.delete(key);
  searchResultCache.set(key, cached);
  return cached;
}

function setCachedSearchResult(key: string, value: ExploreResponse) {
  searchResultCache.delete(key);
  searchResultCache.set(key, value);

  while (searchResultCache.size > MAX_CACHED_SEARCH_RESULTS) {
    const oldest = searchResultCache.keys().next().value;
    if (oldest === undefined) break;
    searchResultCache.delete(oldest);
  }
}

// --- DOM Elements ---
const mockCheckbox = document.getElementById("mock-mode-checkbox") as HTMLInputElement;
const mockToggle = document.getElementById("mock-mode-toggle") as HTMLElement;
const loadMockDemoBtn = document.getElementById("load-mock-demo-btn") as HTMLButtonElement;
const openCrateBtn = document.getElementById("open-crate-btn") as HTMLButtonElement;
const crateCountSpan = document.getElementById("crate-count") as HTMLSpanElement;
const crateModal = document.getElementById("crate-modal") as HTMLDivElement;
const crateModalCountSpan = document.getElementById("crate-modal-count") as HTMLSpanElement;
const crateOpenAllBtn = document.getElementById("crate-open-all-btn") as HTMLButtonElement;
const crateCopyBtn = document.getElementById("crate-copy-btn") as HTMLButtonElement;
const crateClearBtn = document.getElementById("crate-clear-btn") as HTMLButtonElement;
const closeCrateBtn = document.getElementById("close-crate-btn") as HTMLButtonElement;
const crateListEl = document.getElementById("crate-list") as HTMLDivElement;

const themeToggleBtn = document.getElementById("theme-toggle-btn") as HTMLButtonElement;
const shortcutsHelpBtn = document.getElementById("shortcuts-help-btn") as HTMLButtonElement;
const shortcutsModal = document.getElementById("shortcuts-modal") as HTMLDivElement;
const closeShortcutsBtn = document.getElementById("close-shortcuts-btn") as HTMLButtonElement;

const exploreForm = document.getElementById("explore-form") as HTMLFormElement;
const urlInput = document.getElementById("bc-url-input") as HTMLInputElement;
const searchDropdown = document.getElementById("search-dropdown") as HTMLDivElement;
const toggleOptionsBtn = document.getElementById("toggle-options-btn") as HTMLButtonElement;
const discoveryOptionsPanel = document.getElementById("discovery-options-panel") as HTMLDivElement;
const exploreSubmitBtn = document.getElementById("explore-submit-btn") as HTMLButtonElement;

const sortOrderSelect = document.getElementById("sort-order-select") as HTMLSelectElement;
const supporterModeSelect = document.getElementById("supporter-mode-select") as HTMLSelectElement;
const fanCountSelect = document.getElementById("fan-count-select") as HTMLSelectElement;
const freshnessSelect = document.getElementById("freshness-select") as HTMLSelectElement;
const maxResultsSelect = document.getElementById("max-results-select") as HTMLSelectElement;

const seedBanner = document.getElementById("seed-banner") as HTMLElement;
const statusMessage = document.getElementById("status-message") as HTMLDivElement;
const filterSection = document.getElementById("filter-section") as HTMLElement;
const toggleFiltersBtn = document.getElementById("toggle-filters-btn") as HTMLButtonElement;
const activeFiltersSummary = document.getElementById("active-filters-summary") as HTMLDivElement;
const filterCollapsibleBody = document.getElementById("filter-collapsible-body") as HTMLDivElement;

const tableSearchInput = document.getElementById("table-search-input") as HTMLInputElement;
const trackPresetButtons = document.getElementById("track-preset-buttons") as HTMLDivElement;
const minTracksInput = document.getElementById("min-tracks-input") as HTMLInputElement;
const maxTracksInput = document.getElementById("max-tracks-input") as HTMLInputElement;
const minSharedSelect = document.getElementById("min-shared-select") as HTMLSelectElement;
const visibleCountBadge = document.getElementById("visible-count-badge") as HTMLSpanElement;
const tagProgressBadge = document.getElementById("tag-progress-badge") as HTMLSpanElement;
const retryDetailsBtn = document.getElementById("retry-details-btn") as HTMLButtonElement;
const clearFiltersBtn = document.getElementById("clear-filters-btn") as HTMLButtonElement;

const tagModeOrBtn = document.getElementById("tag-mode-or") as HTMLButtonElement;
const tagModeAndBtn = document.getElementById("tag-mode-and") as HTMLButtonElement;
const tagCloud = document.getElementById("tag-cloud") as HTMLDivElement;

const resultsTable = document.getElementById("results-table") as HTMLTableElement;
const resultsTbody = document.getElementById("results-tbody") as HTMLTableSectionElement;

// Audio Player Elements
const audioEl = document.getElementById("audio-element") as HTMLAudioElement;
const prefetchEl = document.getElementById("prefetch-element") as HTMLAudioElement;
const playerArt = document.getElementById("player-art") as HTMLImageElement;
const playerTrackTitle = document.getElementById("player-track-title") as HTMLDivElement;
const playerArtistRelease = document.getElementById("player-artist-release") as HTMLDivElement;
const playerPrevBtn = document.getElementById("player-prev-btn") as HTMLButtonElement;
const playerBackBtn = document.getElementById("player-back-btn") as HTMLButtonElement;
const playerPlayBtn = document.getElementById("player-play-btn") as HTMLButtonElement;
const playerFwdBtn = document.getElementById("player-fwd-btn") as HTMLButtonElement;
const playerNextBtn = document.getElementById("player-next-btn") as HTMLButtonElement;
const playerCurrentTime = document.getElementById("player-current-time") as HTMLSpanElement;
const playerTotalTime = document.getElementById("player-total-time") as HTMLSpanElement;
const playerSeekSlider = document.getElementById("player-seek-slider") as HTMLInputElement;
const playerMuteBtn = document.getElementById("player-mute-btn") as HTMLButtonElement;
const playerVolumeSlider = document.getElementById("player-volume-slider") as HTMLInputElement;
const playerMarkBtn = document.getElementById("player-mark-btn") as HTMLButtonElement;
const playerBcLink = document.getElementById("player-bc-link") as HTMLAnchorElement;

// Keep the display awake while audio is playing. The Wake Lock API is optional
// (secure contexts only), so the player works unchanged without it.
const screenWakeLock =
  typeof navigator !== "undefined" && "wakeLock" in navigator
    ? new ScreenWakeLock({
        request: () => navigator.wakeLock.request("screen"),
        isVisible: () => document.visibilityState === "visible",
        onError: (error) => console.warn("Screen wake lock unavailable:", error),
      })
    : null;

document.addEventListener("visibilitychange", () => {
  void screenWakeLock?.handleVisibilityChange();
});

// --- Search History Helpers (browser Back / Forward) ---
function readSearchCoreFromForm(): SearchCore {
  return normalizeSearchCore({
    url: urlInput.value.trim(),
    sortOrder: sortOrderSelect.value as SortOrder,
    supporterMode: supporterModeSelect.value as SupporterSampleMode,
    fanCount: Number(fanCountSelect.value),
    freshnessCount: Number(freshnessSelect.value),
    maxResults: Number(maxResultsSelect.value),
    mock: isMockMode,
  });
}

function applySearchCoreToForm(core: SearchCore) {
  const normalized = normalizeSearchCore(core);
  urlInput.value = normalized.url;
  sortOrderSelect.value = normalized.sortOrder;
  supporterModeSelect.value = normalized.supporterMode;
  fanCountSelect.value = String(normalized.fanCount);
  freshnessSelect.value = String(normalized.freshnessCount);
  maxResultsSelect.value = String(normalized.maxResults);
  isMockMode = normalized.mock;
  mockCheckbox.checked = isMockMode;
}

function readFiltersFromDom(): FiltersState {
  return normalizeFilters({
    query: searchQueryText,
    tags: Array.from(selectedTags),
    tagMode: tagMatchMode,
    minTracks: minTracksFilter,
    maxTracks: maxTracksFilter,
    minSharedBuyers,
    sortCol: tableSort.column,
    sortAsc: tableSort.ascending,
  });
}

function syncTrackPresetButtons() {
  const preset =
    minTracksFilter === null && maxTracksFilter === null
      ? "all"
      : minTracksFilter === 1 && maxTracksFilter === 1
      ? "single"
      : minTracksFilter === 2 && maxTracksFilter === 5
      ? "ep"
      : minTracksFilter === 6 && maxTracksFilter === null
      ? "album"
      : null;

  trackPresetButtons.querySelectorAll(".chip-btn").forEach((btn) => {
    btn.classList.toggle(
      "active",
      preset !== null && (btn as HTMLElement).dataset.preset === preset
    );
  });
}

function syncSortIndicators() {
  document.querySelectorAll("th.sortable").forEach((el) => {
    const isActive =
      tableSort.column !== null && (el as HTMLElement).dataset.sort === tableSort.column;
    el.classList.toggle("active-sort", isActive);
    const baseText = (el.textContent || "").replace(/[↑↓]\s*$/, "").trim();
    el.textContent = isActive ? `${baseText} ${tableSort.ascending ? "↑" : "↓"}` : baseText;
  });
}

function applyFiltersState(filters: FiltersState) {
  const normalized = normalizeFilters(filters);

  searchQueryText = normalized.query;
  tableSearchInput.value = normalized.query;

  selectedTags.clear();
  for (const tag of normalized.tags) selectedTags.add(tag);

  tagMatchMode = normalized.tagMode;
  tagModeOrBtn.classList.toggle("active", tagMatchMode === "OR");
  tagModeAndBtn.classList.toggle("active", tagMatchMode === "AND");

  minTracksFilter = normalized.minTracks;
  maxTracksFilter = normalized.maxTracks;
  minTracksInput.value = minTracksFilter !== null ? String(minTracksFilter) : "";
  maxTracksInput.value = maxTracksFilter !== null ? String(maxTracksFilter) : "";

  minSharedBuyers = normalized.minSharedBuyers;
  minSharedSelect.value = String(minSharedBuyers);

  tableSort = { column: normalized.sortCol, ascending: normalized.sortAsc };

  syncTrackPresetButtons();
  syncSortIndicators();
}

function buildHistoryUrl(core: SearchCore): string {
  const query = searchCoreToParams(core).toString();
  return `${window.location.pathname}${query ? `?${query}` : ""}`;
}

function getHistorySearchCore(): SearchCore | null {
  const state = history.state as HistoryState | null;
  if (!state || typeof state !== "object" || !state.bcSearch) return null;
  return normalizeSearchCore(state.bcSearch);
}

function writeSearchHistory(
  core: SearchCore,
  filters: FiltersState,
  mode: "push" | "replace"
) {
  const state: HistoryState = {
    bcSearch: normalizeSearchCore(core),
    filters: normalizeFilters(filters),
  };
  const url = buildHistoryUrl(core);

  if (mode === "push") {
    history.pushState(state, "", url);
  } else {
    history.replaceState(state, "", url);
  }
}

function commitSearchHistory(core: SearchCore, filters: FiltersState) {
  const existing = getHistorySearchCore();

  if (existing && !sameSearchCore(existing, core)) {
    writeSearchHistory(core, filters, "push");
  } else {
    // The first search replaces the empty page so Back still leaves the site.
    writeSearchHistory(core, filters, "replace");
  }
}

function persistFiltersToHistory() {
  if (!currentSearchCore) return;

  const existing = getHistorySearchCore();
  if (!existing || !sameSearchCore(existing, currentSearchCore)) return;

  writeSearchHistory(currentSearchCore, readFiltersFromDom(), "replace");
}

function setExploreButtonLoading(label = "Exploring…") {
  exploreSubmitBtn.disabled = true;
  exploreSubmitBtn.classList.add("is-loading");
  exploreSubmitBtn.textContent = label;
  exploreSubmitBtn.setAttribute("aria-busy", "true");
}

function setExploreButtonIdle() {
  exploreSubmitBtn.disabled = false;
  exploreSubmitBtn.classList.remove("is-loading");
  exploreSubmitBtn.textContent = "Explore Supporters";
  exploreSubmitBtn.removeAttribute("aria-busy");
}

// --- Utility Functions ---
function formatDuration(seconds: number): string {
  if (!seconds || !Number.isFinite(seconds) || seconds <= 0) return "--:--";
  const totalSec = Math.round(seconds);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

const HTML_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
};

function escapeHtml(str: string): string {
  return str.replace(/[&<>"'`]/g, (ch) => HTML_ESCAPE_MAP[ch]);
}

/** Avoid replacing a text node when the rendered value is unchanged. */
function setTextIfChanged(el: HTMLElement, value: string) {
  if (el.textContent !== value) el.textContent = value;
}

/** Matches the server's /api/details itemUrl rule; custom Bandcamp domains (shop.example.com) fail it. */
function isBandcampItemUrl(raw: string | null | undefined): boolean {
  if (!raw) return false;
  try {
    const url = new URL(raw);
    const hostname = url.hostname.toLowerCase();
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      (hostname === "bandcamp.com" || hostname.endsWith(".bandcamp.com")) &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

/** Only allow http(s) links; everything else (javascript:, data:, ...) becomes "#". */
function safeLinkUrl(raw: string | null | undefined): string {
  if (!raw) return "#";
  try {
    const url = new URL(raw, window.location.href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "#";
  } catch {
    return "#";
  }
}

/** Allow http(s) images plus the inline data:image artwork used in mock mode. */
function safeImageUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  if (raw.startsWith("data:image/")) return raw;
  try {
    const url = new URL(raw, window.location.href);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
  } catch {
    return "";
  }
}

/** Allow same-origin/HTTP(S) audio, blobs, and data:audio streams. */
function safeMediaUrl(raw: string | null | undefined): string {
  if (!raw) return "";
  try {
    const url = new URL(raw, window.location.href);
    if (url.protocol === "http:" || url.protocol === "https:" || url.protocol === "blob:") {
      return url.href;
    }
    return url.protocol === "data:" && raw.startsWith("data:audio/") ? raw : "";
  } catch {
    return "";
  }
}

function getActiveTrackForRelease(rel: DiscoveredRelease): TrackItem | null {
  const idx = activeTrackIndexByRelease.get(rel.key) ?? 0;
  return rel.tracks[idx] || rel.tracks[0] || rel.featuredTrack || null;
}

type StatusTone = "normal" | "loading" | "warning" | "error";

function showStatus(msg: string, tone: StatusTone = "normal") {
  statusMessage.replaceChildren();
  if (tone === "loading" || tone === "warning") {
    const spinner = document.createElement("span");
    spinner.className = "spinner";
    spinner.setAttribute("aria-hidden", "true");
    statusMessage.append(spinner);
  }
  statusMessage.append(document.createTextNode(msg));
  statusMessage.classList.remove("hidden", "error", "warning", "loading");
  if (tone !== "normal") statusMessage.classList.add(tone);
  statusMessage.setAttribute("role", tone === "error" ? "alert" : "status");
}

function hideStatus() {
  statusMessage.classList.add("hidden");
  statusMessage.removeAttribute("role");
}

function showDetailsRetry(generation: number, mockMode: boolean) {
  detailsRetryState = { generation, mockMode };
  retryDetailsBtn.classList.remove("hidden");
}

function hideDetailsRetry() {
  detailsRetryState = null;
  retryDetailsBtn.classList.add("hidden");
}

/** True only while the current generation is actively fetching details. */
function detailsLoadingActive(): boolean {
  return detailsLoadingGeneration !== null && detailsLoadingGeneration === detailsLoadGeneration;
}

/**
 * Retry hides the focused button before loading. Put focus somewhere useful
 * afterwards instead of leaving it on <body>: the Retry action if more work
 * remains, otherwise the visible count badge (focusable via tabindex="-1").
 */
function restoreFocusAfterDetailsRetry(succeeded: boolean) {
  const active = document.activeElement as HTMLElement | null;
  if (active && active !== document.body) return;
  const target = succeeded ? visibleCountBadge : retryDetailsBtn;
  target.focus({ preventScroll: true });
}

/**
 * The previous results can still be visible when a superseding explore fails.
 * Its details were cancelled by `beginRequestGeneration`, so restore an honest
 * incomplete badge and a Retry action for the current generation. Retry then
 * resumes only the releases that never loaded; nothing restarts automatically.
 */
function restoreIncompleteDetailsState(generation: number, mockMode: boolean) {
  const summary = summarizeDetailsProgress(allReleases);
  if (summary.pending === 0) {
    tagProgressBadge.classList.remove("is-loading");
    tagProgressBadge.classList.add("hidden");
    hideDetailsRetry();
    return;
  }

  tagProgressBadge.classList.remove("hidden", "is-loading");
  tagProgressBadge.textContent = `Tags incomplete (${summary.loaded}/${summary.total})`;
  showDetailsRetry(generation, mockMode);

  // Repaint the still-visible rows so any aborted "loading..." hint becomes
  // "not loaded" while keeping the user's current filters and order.
  applyFiltersAndRender({ rebuildTagCloud: true });
}

function describeRetry(event: ApiRetryEvent): string {
  const seconds = Math.max(1, Math.ceil(event.delayMs / 1000));
  if (event.error instanceof Error && "source" in event.error && event.error.source === "bandcamp") {
    return `Bandcamp is limiting requests. Retrying in ${seconds}s…`;
  }
  if (event.error instanceof Error && "status" in event.error && event.error.status === 429) {
    return `Too many requests. Retrying in ${seconds}s…`;
  }
  return `Connection interrupted. Retrying in ${seconds}s…`;
}

// --- Theme Management (System / Dark / Light) ---
type ThemePref = "system" | "dark" | "light";
const THEME_STORAGE_KEY = "bc_like2like_theme";
let currentThemePref: ThemePref = "system";
const systemLightQuery = window.matchMedia("(prefers-color-scheme: light)");

function getEffectiveTheme(pref: ThemePref): "dark" | "light" {
  if (pref === "dark" || pref === "light") return pref;
  return systemLightQuery.matches ? "light" : "dark";
}

function applyTheme(pref: ThemePref) {
  currentThemePref = pref;
  const effective = getEffectiveTheme(pref);
  if (pref === "system") {
    document.documentElement.removeAttribute("data-theme");
  } else {
    document.documentElement.setAttribute("data-theme", pref);
  }
  document.documentElement.style.colorScheme = effective;

  if (pref === "system") {
    themeToggleBtn.textContent = `◐ Auto (${effective === "dark" ? "Dark" : "Light"})`;
  } else if (pref === "dark") {
    themeToggleBtn.textContent = "🌙 Dark";
  } else {
    themeToggleBtn.textContent = "☀ Light";
  }
}

function initTheme() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY) as ThemePref | null;
    if (saved === "dark" || saved === "light" || saved === "system") {
      currentThemePref = saved;
    }
  } catch {
    // ignore
  }
  applyTheme(currentThemePref);

  systemLightQuery.addEventListener("change", () => {
    if (currentThemePref === "system") {
      applyTheme("system");
    }
  });
}

themeToggleBtn.addEventListener("click", () => {
  const effective = getEffectiveTheme(currentThemePref);
  // If on Auto, switch directly to the opposite of what is currently displayed;
  // then cycle back through the other mode and Auto.
  let next: ThemePref;
  if (currentThemePref === "system") {
    next = effective === "dark" ? "light" : "dark";
  } else if (currentThemePref === "light") {
    next = "dark";
  } else {
    next = "system";
  }
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore
  }
  applyTheme(next);
});

// --- Initialization & Mock Mode Detection ---
const MOCK_DEMO_URL = "https://tobagotracks.bandcamp.com/album/fantasias-for-lock-in";

function startMockDemo() {
  hasStartedSearch = true;
  const fromForm = readSearchCoreFromForm();
  const url = fromForm.url || MOCK_DEMO_URL;
  if (!fromForm.url) urlInput.value = url;
  const mockCore = normalizeSearchCore({ ...fromForm, url, mock: true });
  void runExplore({ core: mockCore, recordHistory: false });
}

async function initApp() {
  initTheme();
  loadCrateFromStorage();
  updateCrateUI();

  const urlParams = new URLSearchParams(window.location.search);
  const urlMockParam = urlParams.get("mock") === "1" || urlParams.get("mock") === "true";

  // Config only controls dev-tool visibility and the default mock demo, so load
  // it alongside startup instead of making deep-link restoration wait for it.
  const configPromise = loadAppConfig();

  // Restore a shared/bookmarked search from the query string immediately.
  let initialCore = searchCoreFromParams(urlParams);
  if (initialCore) {
    // `?mock=1` without a URL only asks for the offline demo, not a search.
    initialCore = initialCore.url ? initialCore : null;
  }
  if (initialCore && urlMockParam) {
    initialCore = normalizeSearchCore({ ...initialCore, mock: true });
  }

  document.documentElement.dataset.appReady = "true";

  if (initialCore) {
    applySearchCoreToForm(initialCore);
    void runExplore({ core: initialCore });
  } else if (urlMockParam) {
    // Explicit mock deep link: start the demo without waiting for /api/config.
    isMockMode = true;
    mockCheckbox.checked = true;
    startMockDemo();
  }

  // Apply config whenever it arrives, but never block the app or a running search.
  const cfg = await configPromise;
  const mockState = resolveMockState(cfg, urlMockParam, isMockMode);
  mockToggle.classList.toggle("hidden", !mockState.showDevTools);
  loadMockDemoBtn.classList.toggle("hidden", !mockState.showDevTools);
  isMockMode = mockState.isMockMode;
  mockCheckbox.checked = isMockMode;

  // Dev convenience: load the offline demo dataset, but don't add a history entry
  // for it. The first real search will replace the initial page entry.
  if (!hasStartedSearch && isMockMode) {
    startMockDemo();
  }
}

mockCheckbox.addEventListener("change", () => {
  isMockMode = mockCheckbox.checked;
});

// Collapsible Discovery Options & Filters
toggleOptionsBtn.addEventListener("click", () => {
  const isHidden = discoveryOptionsPanel.classList.toggle("hidden");
  toggleOptionsBtn.textContent = isHidden ? "⚙ Options ▸" : "⚙ Options ▾";
});

function setFiltersExpanded(expand: boolean) {
  filterCollapsibleBody.classList.toggle("hidden", !expand);
  toggleFiltersBtn.innerHTML = expand ? "⫧ Filters &amp; Tags ▾" : "⫧ Filters &amp; Tags ▸";
}

toggleFiltersBtn.addEventListener("click", () => {
  const isCurrentlyHidden = filterCollapsibleBody.classList.contains("hidden");
  setFiltersExpanded(isCurrentlyHidden);
});

loadMockDemoBtn.addEventListener("click", () => {
  isMockMode = true;
  mockCheckbox.checked = true;
  startMockDemo();
});

retryDetailsBtn.addEventListener("click", () => {
  const retry = detailsRetryState;
  if (!retry) return;
  // A new search owns a different generation; never resume its stale work.
  if (retry.generation !== detailsLoadGeneration) {
    hideDetailsRetry();
    return;
  }
  hideDetailsRetry();
  void loadProgressiveDetails(retry.generation, retry.mockMode, { isRetry: true });
});

// --- Search Box Autocomplete (when typing non-URL text) ---
let searchDebounceTimer: number | null = null;
let searchAbortController: AbortController | null = null;
let renderedSearchItems: SearchResultItem[] = [];

urlInput.addEventListener("input", () => {
  const val = urlInput.value.trim();

  if (searchDebounceTimer !== null) {
    window.clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
  }
  searchAbortController?.abort();
  searchAbortController = null;

  if (
    val.length < 2 ||
    val.startsWith("http://") ||
    val.startsWith("https://") ||
    val.includes(".bandcamp.com")
  ) {
    searchDropdown.classList.add("hidden");
    return;
  }

  searchDebounceTimer = window.setTimeout(async () => {
    searchDebounceTimer = null;
    const controller = new AbortController();
    searchAbortController = controller;

    try {
      showSearchDropdownStatus("Searching Bandcamp…", "loading");
      const data = await apiFetch<{ results: SearchResultItem[] }>(
        `/api/search?q=${encodeURIComponent(val)}${isMockMode ? "&mock=1" : ""}`,
        {
          signal: controller.signal,
          onRetry: (event) => {
            if (!controller.signal.aborted) {
              showSearchDropdownStatus(describeRetry(event), "warning");
            }
          },
        }
      );
      if (controller.signal.aborted) return;
      renderSearchDropdown(data.results || []);
    } catch (error) {
      if (!controller.signal.aborted) {
        showSearchDropdownStatus(formatApiError(error), "error");
      }
    } finally {
      if (searchAbortController === controller) {
        searchAbortController = null;
      }
    }
  }, 280);
});

function showSearchDropdownStatus(message: string, tone: "loading" | "warning" | "error") {
  renderedSearchItems = [];
  searchDropdown.innerHTML = `<div class="search-status ${tone}"><span class="spinner" aria-hidden="true"></span><span>${escapeHtml(message)}</span></div>`;
  searchDropdown.classList.remove("hidden");
}

function renderSearchDropdown(items: SearchResultItem[]) {
  if (items.length === 0) {
    renderedSearchItems = [];
    searchDropdown.classList.add("hidden");
    return;
  }

  renderedSearchItems = items;
  searchDropdown.innerHTML = items
    .map(
      (item, idx) => `
      <div class="search-result-item" data-idx="${idx}">
        <img src="${escapeHtml(safeImageUrl(item.artUrl))}" alt="" loading="lazy" decoding="async" />
        <div class="search-result-meta">
          <div class="search-result-title">${escapeHtml(item.title)}</div>
          <div class="search-result-sub">${escapeHtml(item.artist)} • ${escapeHtml(item.info)}</div>
        </div>
      </div>
    `
    )
    .join("");

  searchDropdown.classList.remove("hidden");
}

searchDropdown.addEventListener("click", (e) => {
  const item = (e.target as HTMLElement).closest<HTMLElement>(".search-result-item");
  if (!item) return;

  const idx = Number(item.dataset.idx);
  const chosen = renderedSearchItems[idx];
  const chosenUrl = chosen ? safeLinkUrl(chosen.url) : "#";
  if (chosen && chosenUrl !== "#") {
    urlInput.value = chosenUrl;
    searchDropdown.classList.add("hidden");
    runExplore();
  }
});

document.addEventListener("click", (e) => {
  if (!urlInput.contains(e.target as Node) && !searchDropdown.contains(e.target as Node)) {
    searchDropdown.classList.add("hidden");
  }
});

// --- Main Explore Action ---
exploreForm.addEventListener("submit", (e) => {
  e.preventDefault();
  searchDropdown.classList.add("hidden");
  runExplore();
});

interface ExploreRunOptions {
  core?: SearchCore;
  filters?: FiltersState | null;
  fromHistory?: boolean;
  recordHistory?: boolean;
}

async function runExplore(options: ExploreRunOptions = {}) {
  const core = normalizeSearchCore(options.core ?? readSearchCoreFromForm());
  const historyFilters = options.filters ? normalizeFilters(options.filters) : null;

  if (!core.url && !core.mock) {
    showStatus("Please paste a Bandcamp track or album URL.", "error");
    return;
  }

  hasStartedSearch = true;
  const currentGen = beginRequestGeneration();
  const exploreController = new AbortController();
  exploreAbortController = exploreController;

  setExploreButtonLoading();
  showStatus(
    core.mock
      ? "Loading offline mock dataset..."
      : "Fetching supporters and scanning their collections...",
    "loading"
  );

  const reqBody: ExploreRequest = {
    url: core.url,
    sortOrder: core.sortOrder,
    supporterMode: core.supporterMode,
    fanCount: core.fanCount,
    freshnessCount: core.freshnessCount,
    maxResults: core.maxResults,
    mock: core.mock,
  };

  try {
    const exploreData = await apiFetch<ExploreResponse>("/api/explore", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(reqBody),
      signal: exploreController.signal,
      timeoutMs: EXPLORE_TIMEOUT_MS,
      onRetry: (event) => {
        if (currentGen === detailsLoadGeneration && !exploreController.signal.aborted) {
          setExploreButtonLoading("Retrying…");
          showStatus(describeRetry(event), "warning");
        }
      },
    });

    if (currentGen !== detailsLoadGeneration || exploreController.signal.aborted) return;
    setCachedSearchResult(searchCoreKey(core), exploreData);

    applyExploreResponse(core, exploreData, historyFilters, currentGen);

    if (options.recordHistory !== false && !options.fromHistory) {
      commitSearchHistory(core, readFiltersFromDom());
    }

    // Launch progressive tag & album tracklist loading in batches. The captured
    // core.mock keeps every details batch in the same mode as this explore.
    if (allReleases.length > 0) {
      loadProgressiveDetails(currentGen, core.mock);
    }
  } catch (err: any) {
    if (currentGen !== detailsLoadGeneration || exploreController.signal.aborted || isAbortError(err)) {
      return;
    }
    // Keep filter persistence pointed at the search that is still on screen.
    currentSearchCore = visibleSearchCore ?? getHistorySearchCore();
    showStatus(formatApiError(err), "error");
    restoreIncompleteDetailsState(
      currentGen,
      visibleSearchCore?.mock ?? currentSearchCore?.mock ?? false
    );
  } finally {
    if (exploreAbortController === exploreController) {
      exploreAbortController = null;
    }
    if (currentGen === detailsLoadGeneration) {
      setExploreButtonIdle();
    }
  }
}

function applyExploreResponse(
  core: SearchCore,
  data: ExploreResponse,
  filters: FiltersState | null,
  generation: number
) {
  cancelTableSearchDebounce();
  currentSearchCore = normalizeSearchCore(core);
  visibleSearchCore = currentSearchCore;
  currentSeed = data.seed;
  allReleases = data.releases || [];
  indexReleases(allReleases);
  clearTableRows();

  // Own details loading before the first paint. Fresh and cached responses both
  // render here before loadProgressiveDetails() runs, so unloaded rows and the
  // tag cloud must already show "loading" rather than "not loaded".
  detailsLoadingGeneration =
    summarizeDetailsProgress(allReleases).pending > 0 ? generation : null;

  activeTrackIndexByRelease.clear();
  expandedAlbumKeys.clear();

  if (filters) {
    applyFiltersState(filters);
  } else {
    // A brand-new search clears tag filters and returns to the natural order for
    // the chosen discovery mode: shared-buyers for `most_shared`, otherwise the
    // server's `newest`/`random` order. Keep the other filter controls as-is.
    selectedTags.clear();
    tableSort = defaultTableSortFor(core.sortOrder);
    syncSortIndicators();
  }

  renderSeedBanner(data);

  if (allReleases.length === 0) {
    showStatus(
      "No streamable co-purchases found for this release (or it has 0 public supporters). Try another release!"
    );
    filterSection.classList.add("hidden");
    resultsTable.classList.add("hidden");
    tagProgressBadge.classList.add("hidden");
    return;
  }

  hideStatus();
  filterSection.classList.remove("hidden");
  resultsTable.classList.remove("hidden");

  if (data.warnings && data.warnings.length > 0) {
    showStatus(data.warnings.join(" "), "warning");
  }
  applyFiltersAndRender({ rebuildTagCloud: true });
}

function restoreSearch(core: SearchCore, filters: FiltersState) {
  const currentGen = beginRequestGeneration();
  setExploreButtonIdle();

  const cached = getCachedSearchResult(searchCoreKey(core));
  if (!cached) {
    void runExplore({ core, filters, fromHistory: true });
    return;
  }

  applyExploreResponse(core, cached, filters, currentGen);

  if (allReleases.some((rel) => !rel.detailsLoaded)) {
    loadProgressiveDetails(currentGen, core.mock);
  } else {
    tagProgressBadge.classList.add("hidden");
  }
}

function resetToEmptyState() {
  beginRequestGeneration();
  cancelTableSearchDebounce();
  cancelScheduledFiltersRender();
  currentSearchCore = null;
  visibleSearchCore = null;
  detailsLoadingGeneration = null;
  currentSeed = null;
  allReleases = [];
  filteredReleases = [];
  indexReleases(allReleases);
  clearTableRows();
  activeTrackIndexByRelease.clear();
  expandedAlbumKeys.clear();

  exploreForm.reset();
  applyFiltersState(DEFAULT_FILTERS);

  hideStatus();
  seedBanner.classList.add("hidden");
  seedBanner.innerHTML = "";
  filterSection.classList.add("hidden");
  resultsTable.classList.add("hidden");
  tagProgressBadge.classList.remove("is-loading");
  tagProgressBadge.classList.add("hidden");
  searchDropdown.classList.add("hidden");
  setExploreButtonIdle();
}

window.addEventListener("popstate", (event) => {
  const state = event.state as HistoryState | null;
  const core = state && state.bcSearch ? normalizeSearchCore(state.bcSearch) : null;

  if (!core) {
    resetToEmptyState();
    return;
  }

  applySearchCoreToForm(core);
  restoreSearch(core, normalizeFilters(state ? state.filters : DEFAULT_FILTERS));
});

function renderSeedBanner(data: ExploreResponse) {
  const s = data.seed;
  seedBanner.classList.remove("hidden");
  seedBanner.innerHTML = `
    <div class="seed-info-left">
      ${s.artUrl ? `<img class="seed-art" src="${escapeHtml(safeImageUrl(s.artUrl))}" alt="" />` : ""}
      <div>
        <div>
          Seed: <a href="${escapeHtml(safeLinkUrl(s.url))}" target="_blank" rel="noopener noreferrer" style="color: var(--accent); font-weight: 600; text-decoration: none;">
            ${escapeHtml(s.title)}
          </a> by <strong>${escapeHtml(s.artist)}</strong>
          ${s.usedAlbumFallback ? `<span class="type-badge" title="Track had 0 supporters so we used its parent album">Album Fallback</span>` : ""}
          ${data.mockMode ? `<span class="mock-pill-badge">TEST / MOCK DATA (Offline Audio)</span>` : ""}
        </div>
        <div style="font-size: 12px; color: var(--text-secondary);">
          Sampled <strong>${s.sampledSupportersCount}</strong> of <strong>${s.totalSupportersFound}</strong> supporters • Discovered <strong>${data.releases.length}</strong> streamable releases
        </div>
      </div>
    </div>
  `;
}

// --- Progressive Background Loader for Tags & Full Album Tracklists ---
function currentDetailsRenderContext(): DetailsRenderContext {
  return {
    query: searchQueryText,
    tags: Array.from(selectedTags),
    minTracks: minTracksFilter,
    maxTracks: maxTracksFilter,
    sortColumn: tableSort.column,
  };
}

/**
 * Common path: no details-dependent filters or sort, so the row order and
 * membership are stable. Paint only the rows from this batch (plus the tag
 * cloud) instead of rebuilding the whole tbody.
 */
function renderDetailsBatchInPlace(batch: readonly DiscoveredRelease[]) {
  withPreservedFocus(() => {
    for (const rel of batch) updateRowDetailsInPlace(rel);
    renderTagCloud();
  });
}

interface DetailsLoadOptions {
  /** Focus a sensible target once a user-triggered Retry finishes. */
  isRetry?: boolean;
}

async function loadProgressiveDetails(
  gen: number,
  mockMode: boolean,
  options: DetailsLoadOptions = {}
) {
  hideDetailsRetry();

  // A retry (or any later load) must never leave a duplicate details loop
  // running. New searches also abort this controller through
  // beginRequestGeneration().
  detailsAbortController?.abort();
  detailsAbortController = null;

  const pending = releasesNeedingDetails(allReleases);
  if (pending.length === 0) {
    detailsLoadingGeneration = null;
    tagProgressBadge.classList.remove("is-loading");
    tagProgressBadge.classList.add("hidden");
    renderTagCloud();
    return;
  }

  const controller = new AbortController();
  detailsAbortController = controller;
  detailsLoadingGeneration = gen;

  const batchSize = 20;
  const total = allReleases.length;
  const initial = summarizeDetailsProgress(allReleases);
  let loadedCount = initial.loaded;
  let stoppedEarly = false;
  let lastBatch: DiscoveredRelease[] = [];
  tagProgressBadge.classList.remove("hidden");
  tagProgressBadge.classList.add("is-loading");
  tagProgressBadge.textContent = `Loading tags (${loadedCount}/${total})…`;

  if (options.isRetry) {
    // One repaint flips stale "not loaded" hints to loading. Individual batches
    // continue with targeted updates; this must not become a per-batch rebuild.
    renderDetailsBatchInPlace(allReleases);
  }

  try {
    for (let i = 0; i < pending.length; i += batchSize) {
      if (gen !== detailsLoadGeneration || controller.signal.aborted) return; // Cancelled by a newer search

      const slice = pending.slice(i, i + batchSize);
      // The server rejects the whole batch if any itemUrl is not a
      // *.bandcamp.com URL (e.g. Bandcamp custom domains from fan data).
      // Skip those items and mark them loaded with no tags instead.
      const sendable = slice.filter((r) => isBandcampItemUrl(r.itemUrl));
      if (sendable.length < slice.length) {
        const sendableSet = new Set(sendable);
        for (const rel of slice) {
          if (!sendableSet.has(rel)) {
            rel.detailsLoaded = true;
            loadedCount++;
          }
        }
      }
      if (sendable.length === 0) {
        lastBatch = slice;
        continue;
      }
      try {
        const data = await apiFetch<DetailsResponse>("/api/details", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: sendable.map((r) => ({ key: r.key, itemUrl: r.itemUrl })),
            mock: mockMode,
          }),
          signal: controller.signal,
          timeoutMs: DETAILS_TIMEOUT_MS,
          onRetry: (event) => {
            if (gen === detailsLoadGeneration && !controller.signal.aborted) {
              tagProgressBadge.textContent = `Retrying tags (${loadedCount}/${total})…`;
              showStatus(describeRetry(event), "warning");
            }
          },
        });

        if (gen !== detailsLoadGeneration || controller.signal.aborted) return;

        lastBatch = slice;
        for (const rel of slice) {
          if (mergeReleaseDetails(rel, data.details?.[rel.key])) loadedCount++;
        }

        tagProgressBadge.textContent = `Loading tags (${loadedCount}/${total})…`;
        // The last batch is followed by the final accurate render below.
        if (i + batchSize < pending.length) {
          if (detailsRequireReconcile(currentDetailsRenderContext())) {
            // Active filters/sort can change membership or order as details
            // arrive; coalesce those into a throttled full reconcile.
            scheduleFiltersRender({ rebuildTagCloud: true });
          } else {
            renderDetailsBatchInPlace(slice);
          }
        }
      } catch (error) {
        if (gen !== detailsLoadGeneration || controller.signal.aborted || isAbortError(error)) {
          return;
        }
        stoppedEarly = true;
        showStatus(
          `${formatApiError(error)} Release details already loaded are still available.`,
          "error"
        );
        break;
      }
    }

    if (gen === detailsLoadGeneration) {
      const completed = !stoppedEarly && summarizeDetailsProgress(allReleases).pending === 0;
      if (!completed) {
        detailsLoadingGeneration = null;
        tagProgressBadge.classList.remove("is-loading");
        tagProgressBadge.textContent = `Tags incomplete (${loadedCount}/${total})`;
        showDetailsRetry(gen, mockMode);
        // A failure can change membership/order (or leave unloaded hints), so
        // keep the full reconcile on this path.
        applyFiltersAndRender({ rebuildTagCloud: true });
      } else {
        detailsLoadingGeneration = null;
        tagProgressBadge.classList.remove("is-loading");
        tagProgressBadge.classList.add("hidden");
        hideStatus();
        hideDetailsRetry();

        if (detailsRequireReconcile(currentDetailsRenderContext())) {
          applyFiltersAndRender({ rebuildTagCloud: true });
        } else {
          // The common path has stable membership and order: paint just the
          // last batch in place instead of rebuilding the whole table.
          cancelScheduledFiltersRender();
          renderDetailsBatchInPlace(lastBatch);
          updateVisibleCountBadge();
        }
      }

      if (options.isRetry) {
        restoreFocusAfterDetailsRetry(completed);
      }
    }
  } finally {
    if (detailsAbortController === controller) {
      detailsAbortController = null;
      if (detailsLoadingGeneration === gen) detailsLoadingGeneration = null;
    }
  }
}

// --- Filtering & Sorting Engine ---
interface RenderOptions {
  /** Rebuild the tag cloud; only needed when the tag data or selection changes. */
  rebuildTagCloud?: boolean;
  /** Snapshot the current filters into history; skip for background/detail renders. */
  persistHistory?: boolean;
}

let scheduledRenderFrame: number | null = null;
let scheduledRenderOptions: RenderOptions = {};

/**
 * Coalesce bursts of background renders (progressive details batches) into a
 * single animation frame. A direct applyFiltersAndRender() call cancels any
 * pending frame so the final render after the last batch is never skipped.
 */
function scheduleFiltersRender(options: RenderOptions) {
  scheduledRenderOptions = {
    rebuildTagCloud: Boolean(scheduledRenderOptions.rebuildTagCloud || options.rebuildTagCloud),
    persistHistory: Boolean(scheduledRenderOptions.persistHistory || options.persistHistory),
  };
  if (scheduledRenderFrame !== null) return;

  scheduledRenderFrame = requestAnimationFrame(() => {
    const pending = scheduledRenderOptions;
    scheduledRenderFrame = null;
    scheduledRenderOptions = {};
    applyFiltersAndRender(pending);
  });
}

function cancelScheduledFiltersRender() {
  if (scheduledRenderFrame === null) return;
  cancelAnimationFrame(scheduledRenderFrame);
  scheduledRenderFrame = null;
  scheduledRenderOptions = {};
}

let tableSearchDebounceTimer: number | null = null;

function cancelTableSearchDebounce() {
  if (tableSearchDebounceTimer === null) return;
  window.clearTimeout(tableSearchDebounceTimer);
  tableSearchDebounceTimer = null;
}

/** Render a user-initiated filter change and snapshot it into history. */
function applyUserFilterChange(options: { rebuildTagCloud?: boolean } = {}) {
  // A pending keystroke render would only duplicate this one.
  cancelTableSearchDebounce();
  applyFiltersAndRender({
    rebuildTagCloud: options.rebuildTagCloud,
    persistHistory: true,
  });
}

function updateVisibleCountBadge() {
  setTextIfChanged(visibleCountBadge, `${filteredReleases.length} of ${allReleases.length} releases`);
}

function applyFiltersAndRender(options: RenderOptions = {}) {
  const { rebuildTagCloud = false, persistHistory = false } = options;
  cancelScheduledFiltersRender();

  const q = searchQueryText.toLowerCase().trim();

  // Sort all releases (not only the matches) so hidden rows keep the same
  // global order and can be shown again without re-sorting.
  const orderedReleases = sortReleasesForTable(
    allReleases,
    tableSort,
    (rel) => getActiveTrackForRelease(rel)?.duration || 0
  );

  filteredReleases = orderedReleases.filter((rel) => {
    // 1. Min shared buyers filter
    if (rel.sharedSupportersCount < minSharedBuyers) return false;

    // 2. Total tracks filter
    if (minTracksFilter !== null && rel.numStreamableTracks < minTracksFilter) return false;
    if (maxTracksFilter !== null && rel.numStreamableTracks > maxTracksFilter) return false;

    // 3. Tag filter
    if (selectedTags.size > 0) {
      const relTagSet = new Set(rel.tags);
      if (tagMatchMode === "OR") {
        let hasAny = false;
        for (const t of selectedTags) {
          if (relTagSet.has(t)) {
            hasAny = true;
            break;
          }
        }
        if (!hasAny) return false;
      } else {
        for (const t of selectedTags) {
          if (!relTagSet.has(t)) return false;
        }
      }
    }

    // 4. Text search filter
    if (q) {
      const activeTrack = getActiveTrackForRelease(rel);
      const matchTitle = rel.title.toLowerCase().includes(q);
      const matchArtist = rel.artist.toLowerCase().includes(q);
      const matchLabel = rel.label?.toLowerCase().includes(q) || false;
      const matchTrack = activeTrack?.title.toLowerCase().includes(q) || false;
      const matchTag = rel.tags.some((t) => t.includes(q));
      if (!matchTitle && !matchArtist && !matchLabel && !matchTrack && !matchTag) {
        return false;
      }
    }

    return true;
  });

  updateVisibleCountBadge();

  const hasActiveFilter =
    selectedTags.size > 0 ||
    searchQueryText.trim() !== "" ||
    minTracksFilter !== null ||
    maxTracksFilter !== null ||
    minSharedBuyers > 1 ||
    isNonDefaultTableSort(
      tableSort,
      currentSearchCore?.sortOrder ?? DEFAULT_SEARCH_CORE.sortOrder
    );
  clearFiltersBtn.classList.toggle("hidden", !hasActiveFilter);

  withPreservedFocus(() => {
    renderActiveFilterChips();

    if (rebuildTagCloud) {
      renderTagCloud();
    }

    ensureTableRows(orderedReleases);
    syncTableRows(orderedReleases);
  });

  // Keep the current history entry's filter snapshot up to date without adding
  // extra Back/Forward stops for every filter tweak.
  if (persistHistory) {
    persistFiltersToHistory();
  }
}

function activeFilterChipHtml(kind: string, value: string, label: string): string {
  return `<button type="button" class="active-filter-chip" data-filter-kind="${kind}" data-filter-value="${escapeHtml(value)}" title="Remove this filter" aria-label="Remove filter: ${escapeHtml(label)}">
    <span>${label}</span>
    <span class="chip-x" aria-hidden="true">✕</span>
  </button>`;
}

let renderedActiveFilterChips = "";

function renderActiveFilterChips() {
  const chips: string[] = [];

  for (const tag of selectedTags) {
    chips.push(activeFilterChipHtml("tag", tag, escapeHtml(tag)));
  }

  if (minTracksFilter !== null || maxTracksFilter !== null) {
    chips.push(activeFilterChipHtml("tracks", "", `Tracks: ${minTracksFilter ?? 1}–${maxTracksFilter ?? "∞"}`));
  }

  if (minSharedBuyers > 1) {
    chips.push(activeFilterChipHtml("shared", "", `${minSharedBuyers}+ buyers`));
  }

  const query = searchQueryText.trim();
  if (query) {
    chips.push(activeFilterChipHtml("search", "", `"${escapeHtml(query)}"`));
  }

  const html = chips.join("");
  if (html === renderedActiveFilterChips) return;
  renderedActiveFilterChips = html;
  activeFiltersSummary.innerHTML = html;
}

function renderTagCloud() {
  const tagCounts = new Map<string, number>();
  for (const rel of allReleases) {
    for (const tag of rel.tags) {
      tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
  }

  const sortedTags = Array.from(tagCounts.entries())
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 40);

  if (sortedTags.length === 0) {
    const summary = summarizeDetailsProgress(allReleases);
    if (summary.pending === 0 && summary.total > 0) {
      tagCloud.innerHTML = `<span class="muted-hint">No tags found.</span>`;
    } else if (detailsLoadingActive()) {
      tagCloud.innerHTML = `<span class="muted-hint" data-details-state="loading">Loading tags from release pages...</span>`;
    } else {
      tagCloud.innerHTML = `<span class="muted-hint" data-details-state="unavailable">Tags not loaded.</span>`;
    }
    return;
  }

  tagCloud.innerHTML = sortedTags
    .map(([tag, count]) => {
      const isSelected = selectedTags.has(tag);
      return `<button type="button" class="tag-pill ${isSelected ? "selected" : ""}" data-tag="${escapeHtml(tag)}">
        <span>${escapeHtml(tag)}</span>
        <span class="tag-count">${count}</span>
      </button>`;
    })
    .join("");
}

tagCloud.addEventListener("click", (e) => {
  const pill = (e.target as HTMLElement).closest<HTMLElement>("[data-tag]");
  const tag = pill?.dataset.tag;
  if (tag) toggleTagFilter(tag);
});

function toggleTagFilter(tag: string) {
  if (selectedTags.has(tag)) {
    selectedTags.delete(tag);
  } else {
    selectedTags.add(tag);
  }
  applyUserFilterChange({ rebuildTagCloud: true });
}

function hasMultipleTracks(rel: DiscoveredRelease): boolean {
  return rel.numStreamableTracks > 1 || rel.tracks.length > 1;
}

function rowTagsHtml(rel: DiscoveredRelease): string {
  if (!rel.detailsLoaded) {
    return detailsLoadingActive()
      ? `<span class="muted-hint" data-details-state="loading">loading...</span>`
      : `<span class="muted-hint" data-details-state="unavailable">not loaded</span>`;
  }
  if (rel.tags.length === 0) return `<span class="muted-hint">—</span>`;
  return rel.tags
    .slice(0, 6)
    .map((t) => {
      const sel = selectedTags.has(t) ? "selected" : "";
      return `<span class="tag-pill ${sel}" data-row-tag="${escapeHtml(t)}">${escapeHtml(t)}</span>`;
    })
    .join("");
}

function tracksCountHtml(rel: DiscoveredRelease): string {
  return `<span class="tracks-count-pill">${rel.numStreamableTracks}<span class="tracks-word"> ${rel.numStreamableTracks === 1 ? "track" : "tracks"}</span></span>`;
}

function expandTracksButtonHtml(rel: DiscoveredRelease, isExpanded: boolean): string {
  return `<button type="button" class="expand-tracks-btn" data-expand-key="${escapeHtml(rel.key)}" title="View and switch between all tracks on this album">
    ${isExpanded ? "▾ Hide tracks" : `▸ ${rel.numStreamableTracks} tracks`}
  </button>`;
}

function releaseRowHtml(rel: DiscoveredRelease): string {
  const activeTrack = getActiveTrackForRelease(rel);
  const isRowPlaying = playingReleaseKey === rel.key;
  const isPaused = audioEl.paused;
  const isExpanded = expandedAlbumKeys.has(rel.key);
  const isMarked = markedCrate.has(rel.key);

  const sharedClass =
    rel.sharedSupportersCount >= 4
      ? "high-overlap"
      : rel.sharedSupportersCount >= 2
      ? "med-overlap"
      : "";

  const supporterNamesTooltip = rel.sharedSupporters
    .map((s) => s.name || s.username)
    .join(", ");

  return `
    <tr class="release-row ${isRowPlaying ? "playing" : ""} ${isExpanded ? "expanded" : ""}" data-key="${escapeHtml(rel.key)}">
      <td class="col-play">
        <button type="button" class="row-play-btn" data-play-key="${escapeHtml(rel.key)}" title="Play / Pause (K)">
          ${isRowPlaying && !isPaused ? "⏸" : "▶"}
        </button>
      </td>
      <td class="col-mark">
        <button type="button" class="row-mark-btn ${isMarked ? "marked" : ""}" data-mark-key="${escapeHtml(rel.key)}" title="Mark / Unmark in Saved Crate (P)">
          ${isMarked ? "★" : "☆"}
        </button>
      </td>
      <td class="col-art">
        <img class="row-art" src="${escapeHtml(safeImageUrl(rel.thumbUrl || rel.artUrl))}" alt="" loading="lazy" decoding="async" />
      </td>
      <td class="col-title">
        <div class="release-title-line">
          <span>${escapeHtml(rel.title)}</span>
          <span class="type-badge">${rel.itemType === "album" ? "Album" : "Track"}</span>
        </div>
        <div class="active-track-sub">
          <span>♪ ${escapeHtml(activeTrack?.title || rel.title)}</span>
          ${hasMultipleTracks(rel) ? expandTracksButtonHtml(rel, isExpanded) : ""}
        </div>
      </td>
      <td class="col-artist">
        <div class="artist-name">${escapeHtml(rel.artist)}</div>
        ${rel.label ? `<div class="label-name">${escapeHtml(rel.label)}</div>` : ""}
      </td>
      <td class="col-shared">
        <span class="shared-badge ${sharedClass}" title="Bought by: ${escapeHtml(supporterNamesTooltip)}">
          ★ ${rel.sharedSupportersCount} ${rel.sharedSupportersCount === 1 ? "buyer" : "buyers"}
        </span>
      </td>
      <td class="col-tracks">
        ${tracksCountHtml(rel)}
      </td>
      <td class="col-duration">
        ${formatDuration(activeTrack?.duration || 0)}
      </td>
      <td class="col-tags">
        <div class="row-tags">${rowTagsHtml(rel)}</div>
      </td>
      <td class="col-link">
        <a href="${escapeHtml(safeLinkUrl(rel.itemUrl))}" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">
          BC ↗
        </a>
      </td>
    </tr>
  `;
}

function albumTracklistHtml(rel: DiscoveredRelease): string {
  const currentIdx = activeTrackIndexByRelease.get(rel.key) ?? 0;
  const isRowPlaying = playingReleaseKey === rel.key;
  const trackButtonsHtml = rel.tracks
    .map((t, idx) => {
      const isSubActive = idx === currentIdx && isRowPlaying;
      return `<button type="button" class="subtrack-btn ${isSubActive ? "active-subtrack" : ""}" data-subtrack-key="${escapeHtml(rel.key)}" data-subtrack-idx="${idx}">
        <span>${t.trackNumber}. ${escapeHtml(t.title)}</span>
        <span style="opacity:0.65;">(${formatDuration(t.duration)})</span>
      </button>`;
    })
    .join("");

  const tracklistHint =
    !rel.detailsLoaded && rel.tracks.length < rel.numStreamableTracks
      ? detailsLoadingActive()
        ? `<span class="muted-hint" style="align-self:center;" data-details-state="loading">Loading full album tracklist...</span>`
        : `<span class="muted-hint" style="align-self:center;" data-details-state="unavailable">Full album tracklist not loaded.</span>`
      : "";

  return `${trackButtonsHtml}${tracklistHint}`;
}

function albumDrawerRowHtml(rel: DiscoveredRelease): string {
  return `
    <tr class="album-tracks-drawer-row" data-drawer-key="${escapeHtml(rel.key)}">
      <td colspan="10">
        <div class="album-tracklist">
          ${albumTracklistHtml(rel)}
        </div>
      </td>
    </tr>
  `;
}

function noResultsRow(): HTMLTableRowElement {
  if (!noResultsRowElement) {
    const row = document.createElement("tr");
    row.className = "no-results-row is-filtered-out";
    row.innerHTML = `
      <td colspan="10">No releases match your current filters. Click <strong>Reset Filters</strong> to clear.</td>
    `;
    noResultsRowElement = row;
  }
  return noResultsRowElement;
}

/** Drop every row and cached node reference (new search or empty state). */
function clearTableRows() {
  resultsTbody.replaceChildren();
  releaseRowElements.clear();
  releaseDrawerElements.clear();
  renderedRowOrderKey = "";
  noResultsRowElement = null;
}

/** Build the full result set once, including drawers for expanded albums. */
function renderAllTableRows(orderedReleases: readonly DiscoveredRelease[]) {
  releaseRowElements.clear();
  releaseDrawerElements.clear();

  resultsTbody.innerHTML = orderedReleases
    .map(
      (rel) =>
        releaseRowHtml(rel) +
        (expandedAlbumKeys.has(rel.key) ? albumDrawerRowHtml(rel) : "")
    )
    .join("");

  resultsTbody.querySelectorAll<HTMLTableRowElement>(".release-row").forEach((row) => {
    const key = row.dataset.key;
    if (key) releaseRowElements.set(key, row);
  });
  resultsTbody
    .querySelectorAll<HTMLTableRowElement>(".album-tracks-drawer-row")
    .forEach((drawer) => {
      const key = drawer.dataset.drawerKey;
      if (key) releaseDrawerElements.set(key, drawer);
    });

  renderedRowOrderKey = rowOrderKey(orderedReleases);
}

/** Move already-built rows into the current sort order. */
function reorderTableRows(orderedReleases: readonly DiscoveredRelease[]) {
  const fragment = document.createDocumentFragment();
  for (const rel of orderedReleases) {
    const row = releaseRowElements.get(rel.key);
    if (!row) continue;
    fragment.appendChild(row);
    const drawer = releaseDrawerElements.get(rel.key);
    if (drawer) fragment.appendChild(drawer);
  }
  resultsTbody.replaceChildren(fragment);
  renderedRowOrderKey = rowOrderKey(orderedReleases);
}

function ensureTableRows(orderedReleases: readonly DiscoveredRelease[]) {
  if (releaseRowElements.size !== allReleases.length) {
    renderAllTableRows(orderedReleases);
    return;
  }
  for (const rel of allReleases) {
    if (!releaseRowElements.has(rel.key)) {
      renderAllTableRows(orderedReleases);
      return;
    }
  }
}

/** Toggle row visibility and apply any order change without reparsing HTML. */
function syncTableRows(orderedReleases: readonly DiscoveredRelease[]) {
  if (rowOrderKey(orderedReleases) !== renderedRowOrderKey) {
    reorderTableRows(orderedReleases);
  }

  const visibleKeys = new Set(filteredReleases.map((rel) => rel.key));
  for (const [key, row] of releaseRowElements) {
    const visible = visibleKeys.has(key);
    row.classList.toggle("is-filtered-out", !visible);

    const drawer = releaseDrawerElements.get(key);
    if (drawer) {
      drawer.classList.toggle(
        "is-filtered-out",
        !visible || !expandedAlbumKeys.has(key)
      );
    }
  }

  if (filteredReleases.length === 0) {
    const row = noResultsRow();
    row.classList.remove("is-filtered-out");
    if (row.parentNode !== resultsTbody) resultsTbody.appendChild(row);
  } else if (noResultsRowElement) {
    noResultsRowElement.classList.add("is-filtered-out");
  }
}

// --- Targeted row updates for playback, marking, and drawers ---
function releaseRowElement(key: string): HTMLTableRowElement | null {
  const cached = releaseRowElements.get(key);
  if (cached?.isConnected) return cached;

  const found = resultsTbody.querySelector<HTMLTableRowElement>(
    `.release-row[data-key="${CSS.escape(key)}"]`
  );
  if (found) releaseRowElements.set(key, found);
  return found;
}

function drawerRowElement(key: string): HTMLTableRowElement | null {
  const cached = releaseDrawerElements.get(key);
  if (cached?.isConnected) return cached;

  const found = resultsTbody.querySelector<HTMLTableRowElement>(
    `.album-tracks-drawer-row[data-drawer-key="${CSS.escape(key)}"]`
  );
  if (found) releaseDrawerElements.set(key, found);
  return found;
}

/**
 * Stable selector for the currently focused control, used to put keyboard
 * focus back after a targeted details update replaces part of a row.
 */
function focusSelectorFor(el: HTMLElement): string | null {
  if (el.id) return `#${CSS.escape(el.id)}`;

  const attributes = [
    "data-play-key",
    "data-mark-key",
    "data-expand-key",
    "data-subtrack-key",
    "data-subtrack-idx",
    "data-row-tag",
    "data-tag",
    "data-filter-kind",
    "data-filter-value",
  ];
  const parts = [el.tagName.toLowerCase()];
  for (const attribute of attributes) {
    const value = el.getAttribute(attribute);
    if (value !== null) parts.push(`[${attribute}="${CSS.escape(value)}"]`);
  }
  if (parts.length === 1) return null;

  const row = el.closest<HTMLElement>(".release-row[data-key]");
  if (row?.dataset.key) {
    return `.release-row[data-key="${CSS.escape(row.dataset.key)}"] ${parts.join("")}`;
  }
  return parts.join("");
}

function withPreservedFocus(update: () => void) {
  const active = document.activeElement as HTMLElement | null;
  const selector = active && active !== document.body ? focusSelectorFor(active) : null;

  update();

  if (selector && document.activeElement !== active) {
    const next = document.querySelector<HTMLElement>(selector);
    // Never move focus into a row that the update just filtered out.
    if (next && !next.closest(".is-filtered-out")) {
      next.focus({ preventScroll: true });
    }
  }
}

/** Repaint one release's details-dependent cells without replacing its row. */
function updateRowDetailsInPlace(rel: DiscoveredRelease) {
  const multipleTracks = hasMultipleTracks(rel);

  // Refined details can prove an album is actually a single track. Drop the
  // expansion state even when the row is currently filtered out of the table,
  // so returning to it later cannot restore a stale "expanded" drawer.
  if (!multipleTracks) {
    expandedAlbumKeys.delete(rel.key);
  }

  const row = releaseRowElement(rel.key);
  if (!row) return;

  // Remove any open tracklist drawer now that the album is single-track.
  if (!multipleTracks) {
    row.classList.remove("expanded");
    const drawer = drawerRowElement(rel.key);
    if (drawer) {
      drawer.remove();
      releaseDrawerElements.delete(rel.key);
    }
  }

  const tagsEl = row.querySelector<HTMLElement>(".col-tags .row-tags");
  if (tagsEl) tagsEl.innerHTML = rowTagsHtml(rel);

  const tracksEl = row.querySelector<HTMLElement>(".col-tracks");
  if (tracksEl) tracksEl.innerHTML = tracksCountHtml(rel);

  const activeTrack = getActiveTrackForRelease(rel);
  const subtitle = row.querySelector<HTMLElement>(".active-track-sub > span");
  if (subtitle) subtitle.textContent = `♪ ${activeTrack?.title || rel.title}`;

  const subtitleRow = row.querySelector<HTMLElement>(".active-track-sub");
  if (subtitleRow) {
    const expandBtn = subtitleRow.querySelector<HTMLButtonElement>(".expand-tracks-btn");
    if (multipleTracks) {
      if (!expandBtn) {
        subtitleRow.insertAdjacentHTML(
          "beforeend",
          expandTracksButtonHtml(rel, expandedAlbumKeys.has(rel.key))
        );
      } else {
        expandBtn.textContent = expandedAlbumKeys.has(rel.key)
          ? "▾ Hide tracks"
          : `▸ ${rel.numStreamableTracks} tracks`;
      }
    } else if (expandBtn) {
      expandBtn.remove();
    }
  }

  const durationCell = row.querySelector<HTMLElement>(".col-duration");
  if (durationCell) durationCell.textContent = formatDuration(activeTrack?.duration || 0);

  if (multipleTracks) updateDrawerContents(rel);
}

/** Refresh an already-expanded drawer's tracklist without collapsing it. */
function updateDrawerContents(rel: DiscoveredRelease) {
  const drawer = drawerRowElement(rel.key);
  if (!drawer) return;
  const tracklist = drawer.querySelector<HTMLElement>(".album-tracklist");
  if (!tracklist) return;
  tracklist.innerHTML = albumTracklistHtml(rel);
}

function updateDrawerActiveState(rel: DiscoveredRelease) {
  const drawer = drawerRowElement(rel.key);
  if (!drawer) return;

  const currentIdx = activeTrackIndexByRelease.get(rel.key) ?? 0;
  const isRowPlaying = playingReleaseKey === rel.key;
  drawer.querySelectorAll<HTMLElement>("[data-subtrack-idx]").forEach((btn) => {
    const idx = Number(btn.dataset.subtrackIdx);
    btn.classList.toggle("active-subtrack", isRowPlaying && idx === currentIdx);
  });
}

function updateRowPlaybackState(rel: DiscoveredRelease) {
  const row = releaseRowElement(rel.key);
  if (!row) return;

  const isRowPlaying = playingReleaseKey === rel.key;
  row.classList.toggle("playing", isRowPlaying);

  const playBtn = row.querySelector<HTMLButtonElement>(".row-play-btn");
  if (playBtn) {
    playBtn.textContent = isRowPlaying && !audioEl.paused ? "⏸" : "▶";
  }

  const activeTrack = getActiveTrackForRelease(rel);
  const subtitle = row.querySelector<HTMLElement>(".active-track-sub > span");
  if (subtitle) {
    subtitle.textContent = `♪ ${activeTrack?.title || rel.title}`;
  }

  const durationCell = row.querySelector<HTMLElement>(".col-duration");
  if (durationCell) {
    durationCell.textContent = formatDuration(activeTrack?.duration || 0);
  }

  updateDrawerActiveState(rel);
}

function updateRowMarkedState(key: string) {
  const row = releaseRowElement(key);
  if (!row) return;

  const isMarked = markedCrate.has(key);
  const markBtn = row.querySelector<HTMLButtonElement>(".row-mark-btn");
  if (markBtn) {
    markBtn.classList.toggle("marked", isMarked);
    markBtn.textContent = isMarked ? "★" : "☆";
  }
}

function updateRowExpandedState(rel: DiscoveredRelease) {
  const row = releaseRowElement(rel.key);
  if (!row) return;

  const isExpanded = expandedAlbumKeys.has(rel.key);
  row.classList.toggle("expanded", isExpanded);

  const expandBtn = row.querySelector<HTMLButtonElement>(".expand-tracks-btn");
  if (expandBtn) {
    expandBtn.textContent = isExpanded
      ? "▾ Hide tracks"
      : `▸ ${rel.numStreamableTracks} tracks`;
  }

  const existingDrawer = drawerRowElement(rel.key);
  if (isExpanded) {
    if (!existingDrawer) {
      row.insertAdjacentHTML("afterend", albumDrawerRowHtml(rel));
      const inserted = row.nextElementSibling;
      if (
        inserted instanceof HTMLTableRowElement &&
        inserted.classList.contains("album-tracks-drawer-row")
      ) {
        releaseDrawerElements.set(rel.key, inserted);
        inserted.classList.toggle(
          "is-filtered-out",
          row.classList.contains("is-filtered-out")
        );
      }
    }
  } else if (existingDrawer) {
    existingDrawer.remove();
    releaseDrawerElements.delete(rel.key);
  }
}

function updateCurrentPlaybackPlayButton() {
  if (!playingReleaseKey) return;
  const row = releaseRowElement(playingReleaseKey);
  const playBtn = row?.querySelector<HTMLButtonElement>(".row-play-btn");
  if (playBtn) setTextIfChanged(playBtn, audioEl.paused ? "▶" : "⏸");
}

// --- Table Event Delegation ---
resultsTbody.addEventListener("click", (e) => {
  const target = e.target as HTMLElement;

  // Links inside rows should open normally instead of triggering row playback.
  if (target.closest("a")) return;

  // 0. Mark / Star button clicked inside row
  const markBtn = target.closest("[data-mark-key]") as HTMLElement | null;
  if (markBtn) {
    e.stopPropagation();
    const key = markBtn.dataset.markKey;
    if (key) toggleMarkReleaseByKey(key);
    return;
  }

  // 1. Tag pill clicked inside row
  const tagEl = target.closest("[data-row-tag]") as HTMLElement | null;
  if (tagEl) {
    e.stopPropagation();
    const tag = tagEl.dataset.rowTag;
    if (tag) toggleTagFilter(tag);
    return;
  }

  // 2. Expand/collapse album tracklist button
  const expandBtn = target.closest("[data-expand-key]") as HTMLElement | null;
  if (expandBtn) {
    e.stopPropagation();
    const key = expandBtn.dataset.expandKey;
    if (key) {
      const rel = releaseFor(key);
      if (rel) {
        if (expandedAlbumKeys.has(key)) expandedAlbumKeys.delete(key);
        else expandedAlbumKeys.add(key);
        updateRowExpandedState(rel);
      }
    }
    return;
  }

  // 3. Specific sub-track inside expanded album drawer clicked
  const subtrackBtn = target.closest("[data-subtrack-key]") as HTMLElement | null;
  if (subtrackBtn) {
    e.stopPropagation();
    const key = subtrackBtn.dataset.subtrackKey!;
    const idx = Number(subtrackBtn.dataset.subtrackIdx || 0);
    activeTrackIndexByRelease.set(key, idx);
    playReleaseByKey(key, true);
    return;
  }

  // 4. Play button or anywhere else on the release row
  const rowEl = target.closest(".release-row") as HTMLElement | null;
  if (rowEl && rowEl.dataset.key) {
    const key = rowEl.dataset.key;
    if (playingReleaseKey === key) {
      togglePlayPause();
    } else {
      playReleaseByKey(key, true);
    }
  }
});

// Column Sorting Click Handlers
document.querySelectorAll("th.sortable").forEach((th) => {
  th.addEventListener("click", () => {
    const col = (th as HTMLElement).dataset.sort as TableSortColumn;
    if (!col) return;
    if (tableSort.column === col) {
      tableSort = { column: col, ascending: !tableSort.ascending };
    } else {
      tableSort = { column: col, ascending: col === "title" || col === "artist" };
    }

    syncSortIndicators();
    applyUserFilterChange();
  });
});

// --- Filter Bar Listeners ---
tableSearchInput.addEventListener("input", () => {
  searchQueryText = tableSearchInput.value;
  cancelTableSearchDebounce();
  tableSearchDebounceTimer = window.setTimeout(() => {
    tableSearchDebounceTimer = null;
    applyFiltersAndRender({ persistHistory: true });
  }, 150);
});

trackPresetButtons.querySelectorAll(".chip-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    trackPresetButtons.querySelectorAll(".chip-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    const preset = (btn as HTMLElement).dataset.preset;
    if (preset === "single") {
      minTracksFilter = 1;
      maxTracksFilter = 1;
    } else if (preset === "ep") {
      minTracksFilter = 2;
      maxTracksFilter = 5;
    } else if (preset === "album") {
      minTracksFilter = 6;
      maxTracksFilter = null;
    } else {
      minTracksFilter = null;
      maxTracksFilter = null;
    }
    minTracksInput.value = minTracksFilter !== null ? String(minTracksFilter) : "";
    maxTracksInput.value = maxTracksFilter !== null ? String(maxTracksFilter) : "";
    applyUserFilterChange();
  });
});

function onTrackRangeManualInput() {
  trackPresetButtons.querySelectorAll(".chip-btn").forEach((b) => b.classList.remove("active"));
  const minVal = parseInt(minTracksInput.value, 10);
  const maxVal = parseInt(maxTracksInput.value, 10);
  minTracksFilter = Number.isFinite(minVal) && minVal > 0 ? minVal : null;
  maxTracksFilter = Number.isFinite(maxVal) && maxVal > 0 ? maxVal : null;
  applyUserFilterChange();
}

minTracksInput.addEventListener("input", onTrackRangeManualInput);
maxTracksInput.addEventListener("input", onTrackRangeManualInput);

minSharedSelect.addEventListener("change", () => {
  minSharedBuyers = Number(minSharedSelect.value) || 1;
  applyUserFilterChange();
});

tagModeOrBtn.addEventListener("click", () => {
  tagMatchMode = "OR";
  tagModeOrBtn.classList.add("active");
  tagModeAndBtn.classList.remove("active");
  applyUserFilterChange();
});

tagModeAndBtn.addEventListener("click", () => {
  tagMatchMode = "AND";
  tagModeAndBtn.classList.add("active");
  tagModeOrBtn.classList.remove("active");
  applyUserFilterChange();
});

clearFiltersBtn.addEventListener("click", () => {
  selectedTags.clear();
  searchQueryText = "";
  tableSearchInput.value = "";
  minTracksFilter = null;
  maxTracksFilter = null;
  minTracksInput.value = "";
  maxTracksInput.value = "";
  minSharedBuyers = 1;
  minSharedSelect.value = "1";
  trackPresetButtons.querySelectorAll(".chip-btn").forEach((b) => {
    b.classList.toggle("active", (b as HTMLElement).dataset.preset === "all");
  });
  // Reset Filters restores the discovery order too: `newest`/`random` searches
  // return to server order instead of keeping a column sort the user picked.
  tableSort = defaultTableSortFor(currentSearchCore?.sortOrder ?? DEFAULT_SEARCH_CORE.sortOrder);
  syncSortIndicators();
  applyUserFilterChange({ rebuildTagCloud: true });
});

activeFiltersSummary.addEventListener("click", (e) => {
  const chip = (e.target as HTMLElement).closest("[data-filter-kind]") as HTMLElement | null;
  if (!chip) return;

  const kind = chip.dataset.filterKind;
  const value = chip.dataset.filterValue || "";

  if (kind === "tag") {
    selectedTags.delete(value);
  } else if (kind === "tracks") {
    minTracksFilter = null;
    maxTracksFilter = null;
    minTracksInput.value = "";
    maxTracksInput.value = "";
    trackPresetButtons.querySelectorAll(".chip-btn").forEach((b) => {
      b.classList.toggle("active", (b as HTMLElement).dataset.preset === "all");
    });
  } else if (kind === "shared") {
    minSharedBuyers = 1;
    minSharedSelect.value = "1";
  } else if (kind === "search") {
    searchQueryText = "";
    tableSearchInput.value = "";
  } else {
    return;
  }

  applyUserFilterChange({ rebuildTagCloud: kind === "tag" });
});

// --- Saved Crate (Marking with P) ---
function toggleMarkReleaseByKey(key: string) {
  if (markedCrate.has(key)) {
    markedCrate.delete(key);
  } else {
    const rel = releaseFor(key);
    if (rel) {
      markedCrate.set(key, {
        key: rel.key,
        title: rel.title,
        artist: rel.artist,
        itemUrl: safeLinkUrl(rel.itemUrl),
        artUrl: safeImageUrl(rel.thumbUrl || rel.artUrl),
      });
    }
  }
  saveCrateToStorage();
  updateCrateUI();
  updateRowMarkedState(key);
}

function updateCrateUI() {
  const count = markedCrate.size;
  setTextIfChanged(crateCountSpan, String(count));
  setTextIfChanged(crateModalCountSpan, String(count));

  if (playingReleaseKey) {
    const isCurrentMarked = markedCrate.has(playingReleaseKey);
    playerMarkBtn.classList.remove("disabled");
    playerMarkBtn.classList.toggle("btn-marked-active", isCurrentMarked);
  } else {
    playerMarkBtn.classList.add("disabled");
    playerMarkBtn.classList.remove("btn-marked-active");
  }

  // The crate list only needs to stay in sync while its modal is visible.
  if (!crateModal.classList.contains("hidden")) {
    renderCrateList();
  }
}

function renderCrateList() {
  const items = Array.from(markedCrate.values());
  if (items.length === 0) {
    crateListEl.innerHTML = `<div class="muted-hint" style="padding: 20px; text-align: center;">No releases marked yet. Press <kbd>P</kbd> while playing a track or click ☆ next to any row.</div>`;
    return;
  }

  crateListEl.innerHTML = items
    .map(
      (item) => `
      <div class="crate-item">
        <img src="${escapeHtml(safeImageUrl(item.artUrl))}" alt="" loading="lazy" decoding="async" />
        <div class="crate-item-info">
          <div class="crate-item-title">${escapeHtml(item.title)}</div>
          <div class="crate-item-artist">${escapeHtml(item.artist)}</div>
        </div>
        <a href="${escapeHtml(safeLinkUrl(item.itemUrl))}" target="_blank" rel="noopener noreferrer" class="btn btn-ghost btn-xs">Open ↗</a>
        <button type="button" class="btn btn-ghost btn-xs" data-remove-crate="${escapeHtml(item.key)}">✕</button>
      </div>
    `
    )
    .join("");
}

crateListEl.addEventListener("click", (e) => {
  const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-remove-crate]");
  const key = btn?.dataset.removeCrate;
  if (key) toggleMarkReleaseByKey(key);
});

// --- Media Session: lock screen / OS media controls ---
// Browsers expose the controls, but the app must publish metadata and map the
// hardware transport buttons to the player for title/artwork and next/prev.
const mediaSession: MediaSession | null =
  typeof navigator !== "undefined" && "mediaSession" in navigator
    ? navigator.mediaSession
    : null;

/** Builds the artwork list, de-duplicating the same image used for art/thumb. */
function mediaSessionArtwork(rel: DiscoveredRelease): MediaImage[] {
  const urls = [rel.artUrl, rel.thumbUrl]
    .map((raw) => safeImageUrl(raw))
    .filter((url, index, all) => url !== "" && all.indexOf(url) === index);

  return urls.map((src, index) => {
    // Inline mock artwork has no meaningful dimensions, so omit `sizes`.
    if (src.startsWith("data:")) return { src };
    return index === 0 ? { src, sizes: "700x700" } : { src, sizes: "100x100" };
  });
}

function updateMediaSessionMetadata(rel: DiscoveredRelease, track: TrackItem) {
  if (!mediaSession || typeof MediaMetadata === "undefined") return;
  try {
    mediaSession.metadata = new MediaMetadata({
      title: track.title,
      artist: track.artist || rel.artist,
      album: rel.title,
      artwork: mediaSessionArtwork(rel),
    });
  } catch {
    // Metadata is best-effort; playback must never fail because of it.
  }
}

/** Mirrors the player position so the OS scrubber tracks the current track. */
function updateMediaSessionPosition() {
  if (!mediaSession || typeof mediaSession.setPositionState !== "function") return;
  const duration = audioEl.duration;
  if (!Number.isFinite(duration) || duration <= 0) return;
  try {
    mediaSession.setPositionState({
      duration,
      playbackRate: audioEl.playbackRate || 1,
      position: Math.min(Math.max(audioEl.currentTime || 0, 0), duration),
    });
  } catch {
    // Some browsers reject transient states while loading or seeking.
  }
}

function setMediaSessionPlaybackState(state: MediaSessionPlaybackState) {
  if (!mediaSession) return;
  try {
    mediaSession.playbackState = state;
  } catch {
    // Ignore browsers that expose MediaSession but not playbackState.
  }
}

function setupMediaSessionControls() {
  if (!mediaSession || typeof mediaSession.setActionHandler !== "function") return;

  const setHandler = (
    action: MediaSessionAction,
    handler: MediaSessionActionHandler | null
  ) => {
    try {
      mediaSession.setActionHandler(action, handler);
    } catch {
      // Unsupported actions (or media keys) are expected on some platforms.
    }
  };

  setHandler("play", togglePlayPause);
  setHandler("pause", togglePlayPause);
  setHandler("previoustrack", playPrevTrackInTable);
  setHandler("nexttrack", playNextTrackInTable);
  setHandler("seekbackward", (details) => skipSeconds(-(details.seekOffset ?? 30)));
  setHandler("seekforward", (details) => skipSeconds(details.seekOffset ?? 30));
  setHandler("seekto", (details) => {
    if (typeof details.seekTime !== "number") return;
    audioEl.currentTime = Math.max(0, details.seekTime);
  });
  setHandler("stop", () => {
    audioEl.pause();
    audioEl.currentTime = 0;
  });
}

// --- Transport status: loading / buffering feedback ---
let playerStatus = INITIAL_PLAYER_STATUS;

function setPlayerStatus(event: PlayerStatusEvent) {
  const wasBusy = playerStatus.busy;
  playerStatus = reducePlayerStatus(playerStatus, event);

  // Media events often repeat (playing, canplay). Only the busy transition
  // needs to touch the transport control.
  if (playerStatus.busy === wasBusy) return;

  playerPlayBtn.classList.toggle("is-buffering", playerStatus.busy);
  if (playerStatus.busy) {
    playerPlayBtn.setAttribute("aria-busy", "true");
    playerPlayBtn.title = "Buffering…";
  } else {
    playerPlayBtn.removeAttribute("aria-busy");
    playerPlayBtn.title = "Play / Pause (K / Space)";
  }
}

// --- Next-track prefetch (second audio element) ---
// Warming the next stream in a separate element lets the browser cache/connect
// before the current track ends, making album playback feel closer to gapless.
let prefetchTarget: string | null = null;

function prefetchNextTrack() {
  const currentRel = playingReleaseKey ? releaseFor(playingReleaseKey) ?? null : null;
  const next = findNextTrack(filteredReleases, currentRel, activeTrackIndexByRelease);
  const streamUrl = next ? safeMediaUrl(next.track.streamUrl) : "";
  const target = next && streamUrl ? `${next.releaseKey}:${next.track.id}` : "";
  const currentTarget =
    playingReleaseKey && playingTrackId !== null
      ? `${playingReleaseKey}:${playingTrackId}`
      : "";

  // Nothing queued, or "next" wraps back to the track already in the player.
  if (!target || target === currentTarget) {
    clearPrefetch();
    return;
  }

  if (prefetchTarget === target && prefetchEl.src === streamUrl) return;

  prefetchTarget = target;
  prefetchEl.src = streamUrl;
  prefetchEl.load();
}

function clearPrefetch() {
  if (!prefetchTarget && !prefetchEl.getAttribute("src")) return;
  prefetchTarget = null;
  prefetchEl.removeAttribute("src");
  prefetchEl.load();
}

// --- Native HTML5 Audio Player & Controls ---
function playReleaseByKey(key: string, forceReload = false) {
  const rel = releaseFor(key);
  if (!rel) return;

  const track = getActiveTrackForRelease(rel);
  const streamUrl = track ? safeMediaUrl(track.streamUrl) : "";
  if (!track || !streamUrl) return;

  const isSameTrack = playingReleaseKey === key && playingTrackId === track.id;
  if (isSameTrack && !forceReload) {
    togglePlayPause();
    return;
  }

  const previousReleaseKey = playingReleaseKey;

  // Drop any buffered next-track data before loading the new source.
  clearPrefetch();

  // Stop any previous track immediately and load the new stream
  audioEl.pause();
  playingReleaseKey = rel.key;
  playingTrackId = track.id;

  // Automatically fold out the "X tracks" drawer when playing an album with
  // multiple tracks, inserting only that release's drawer row.
  if (
    (rel.numStreamableTracks > 1 || rel.tracks.length > 1) &&
    !expandedAlbumKeys.has(rel.key)
  ) {
    expandedAlbumKeys.add(rel.key);
    updateRowExpandedState(rel);
  }

  audioEl.src = streamUrl;
  audioEl.currentTime = 0;
  setPlayerStatus("load-start");
  audioEl.play().catch((err) => {
    console.warn("Playback failed:", err);
  });

  // Update OS media controls (lock screen, notification, headphones, etc.)
  updateMediaSessionMetadata(rel, track);
  updateMediaSessionPosition();

  // Update sticky player bar UI
  playerArt.src = safeImageUrl(rel.artUrl || rel.thumbUrl);
  setTextIfChanged(playerTrackTitle, track.title);
  setTextIfChanged(playerArtistRelease, `${rel.artist} — ${rel.title}`);
  setTextIfChanged(playerTotalTime, formatDuration(track.duration));
  setTextIfChanged(playerCurrentTime, "0:00");
  if (playerSeekSlider.value !== "0") playerSeekSlider.value = "0";

  playerBcLink.href = safeLinkUrl(rel.itemUrl);
  playerBcLink.classList.remove("disabled");

  updateCrateUI();

  if (previousReleaseKey && previousReleaseKey !== rel.key) {
    const previousRel = releaseFor(previousReleaseKey);
    if (previousRel) updateRowPlaybackState(previousRel);
  }
  updateRowPlaybackState(rel);
  scrollPlayingRowIntoView();
}

function togglePlayPause() {
  if (!playingReleaseKey) {
    if (filteredReleases.length > 0) {
      playReleaseByKey(filteredReleases[0].key, true);
    }
    return;
  }

  if (audioEl.paused) {
    audioEl.play().catch(() => {});
  } else {
    audioEl.pause();
  }
}

function playNextTrackInTable() {
  if (filteredReleases.length === 0) return;

  const currentRel = playingReleaseKey ? releaseFor(playingReleaseKey) ?? null : null;
  const next = findNextTrack(filteredReleases, currentRel, activeTrackIndexByRelease);
  if (!next) return;

  activeTrackIndexByRelease.set(next.releaseKey, next.trackIndex);
  playReleaseByKey(next.releaseKey, true);
}

function playPrevTrackInTable() {
  if (filteredReleases.length === 0) return;
  if (!playingReleaseKey) {
    playReleaseByKey(filteredReleases[0].key, true);
    return;
  }

  // If more than 4 seconds into track, restart track; if pressed rapidly, go to previous row
  const currentIdx = filteredReleases.findIndex((r) => r.key === playingReleaseKey);
  const prevIdx = currentIdx <= 0 ? filteredReleases.length - 1 : currentIdx - 1;
  playReleaseByKey(filteredReleases[prevIdx].key, true);
}

function skipSeconds(deltaSeconds: number) {
  if (!playingReleaseKey || !audioEl.src) return;
  const currentRel = releaseFor(playingReleaseKey);
  const fallbackDuration = currentRel
    ? getActiveTrackForRelease(currentRel)?.duration || 0
    : 0;
  const duration = Number.isFinite(audioEl.duration) && audioEl.duration > 0
    ? audioEl.duration
    : fallbackDuration;

  const nextTime = Math.max(0, Math.min(duration || 9999, audioEl.currentTime + deltaSeconds));
  audioEl.currentTime = nextTime;
}

function scrollPlayingRowIntoView() {
  if (!playingReleaseKey) return;
  const row = releaseRowElement(playingReleaseKey);
  if (row && !row.classList.contains("is-filtered-out")) {
    row.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
}

// Audio Element Events
audioEl.addEventListener("play", () => {
  setTextIfChanged(playerPlayBtn, "⏸");
  setMediaSessionPlaybackState("playing");
  void screenWakeLock?.setPlaying(true);
  updateCurrentPlaybackPlayButton();
});

audioEl.addEventListener("pause", () => {
  setTextIfChanged(playerPlayBtn, "▶");
  setMediaSessionPlaybackState("paused");
  setPlayerStatus("pause");
  void screenWakeLock?.setPlaying(false);
  updateCurrentPlaybackPlayButton();
});

audioEl.addEventListener("playing", () => {
  setPlayerStatus("playing");
});

audioEl.addEventListener("waiting", () => {
  setPlayerStatus("waiting");
});

audioEl.addEventListener("canplay", () => {
  setPlayerStatus("canplay");
});

audioEl.addEventListener("error", () => {
  setPlayerStatus("error");
  void screenWakeLock?.setPlaying(false);
});

function updatePlayerTotalTime() {
  const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
  if (dur > 0) setTextIfChanged(playerTotalTime, formatDuration(dur));
}

audioEl.addEventListener("loadedmetadata", updatePlayerTotalTime);
audioEl.addEventListener("durationchange", updatePlayerTotalTime);

audioEl.addEventListener("timeupdate", () => {
  const cur = audioEl.currentTime || 0;
  const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
  setTextIfChanged(playerCurrentTime, formatDuration(cur));
  if (dur > 0) {
    const nextSliderValue = String((cur / dur) * 100);
    if (playerSeekSlider.value !== nextSliderValue) {
      playerSeekSlider.value = nextSliderValue;
    }
  }
  updateMediaSessionPosition();

  // Warm the next stream once the current track is near its end.
  if (playingReleaseKey && shouldPrefetchNext(cur, dur)) {
    prefetchNextTrack();
  }
});

audioEl.addEventListener("ended", () => {
  setPlayerStatus("ended");
  // Same behaviour as the Next shortcut: continue within the album, then move to the next row
  playNextTrackInTable();
});

// Map lock-screen / headphone transport buttons to the player.
setupMediaSessionControls();

// Player Buttons & Sliders
playerPlayBtn.addEventListener("click", togglePlayPause);
playerNextBtn.addEventListener("click", playNextTrackInTable);
playerPrevBtn.addEventListener("click", playPrevTrackInTable);
playerFwdBtn.addEventListener("click", () => skipSeconds(30));
playerBackBtn.addEventListener("click", () => skipSeconds(-30));

playerSeekSlider.addEventListener("input", () => {
  const dur = Number.isFinite(audioEl.duration) && audioEl.duration > 0 ? audioEl.duration : 0;
  if (dur > 0) {
    const pct = Number(playerSeekSlider.value) / 100;
    audioEl.currentTime = pct * dur;
  }
});

playerMuteBtn.addEventListener("click", () => {
  audioEl.muted = !audioEl.muted;
  playerMuteBtn.textContent = audioEl.muted ? "🔇" : "🔊";
});

playerVolumeSlider.addEventListener("input", () => {
  audioEl.volume = Number(playerVolumeSlider.value);
  if (audioEl.volume > 0 && audioEl.muted) {
    audioEl.muted = false;
    playerMuteBtn.textContent = "🔊";
  }
});

// --- Global Keyboard Shortcuts ---
/** Native controls that should receive Space instead of the media shortcut. */
function activatesWithSpace(el: HTMLElement | null): boolean {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === "button" || tag === "summary") return true;
  if (tag === "a" && el.hasAttribute("href")) return true;
  const role = el.getAttribute("role");
  return role === "button" || role === "link" || role === "checkbox" || role === "switch";
}

document.addEventListener("keydown", (e) => {
  const activeTag = (document.activeElement?.tagName || "").toLowerCase();
  const isTyping =
    activeTag === "input" ||
    activeTag === "textarea" ||
    activeTag === "select" ||
    (document.activeElement as HTMLElement)?.isContentEditable;

  // Allow Escape to blur inputs or close modal
  if (e.key === "Escape") {
    if (!shortcutsModal.classList.contains("hidden")) {
      shortcutsModal.classList.add("hidden");
      return;
    }
    if (!crateModal.classList.contains("hidden")) {
      crateModal.classList.add("hidden");
      return;
    }
    if (isTyping) {
      (document.activeElement as HTMLElement).blur();
      searchDropdown.classList.add("hidden");
    }
    return;
  }

  // Do not trigger media shortcuts when typing in an input field (except range sliders)
  if (isTyping && (document.activeElement as HTMLInputElement)?.type !== "range") {
    return;
  }

  // Space activates a focused button/link/role=button; do not toggle playback.
  // Real buttons handle Space natively; links and custom role controls do not,
  // so activate them explicitly instead of letting Space scroll the page.
  const activeElement = document.activeElement as HTMLElement | null;
  if ((e.code === "Space" || e.key === " ") && activatesWithSpace(activeElement)) {
    const tag = activeElement?.tagName.toLowerCase();
    if (activeElement && tag !== "button" && tag !== "summary") {
      e.preventDefault();
      // Holding Space repeats keydown; activate the link/custom control only
      // once so it cannot open a tab or toggle a checkbox on every repeat.
      if (!e.repeat) activeElement.click();
    }
    return;
  }

  if (e.code === "Space" || e.key === "k" || e.key === "K") {
    e.preventDefault();
    togglePlayPause();
  } else if (e.key === ";" || e.key === ":" || e.key === "n" || e.key === "N" || e.key === "ArrowDown") {
    e.preventDefault();
    playNextTrackInTable();
  } else if (e.key === "h" || e.key === "H" || e.key === "ArrowUp") {
    e.preventDefault();
    playPrevTrackInTable();
  } else if (e.key === "p" || e.key === "P") {
    e.preventDefault();
    if (playingReleaseKey) {
      toggleMarkReleaseByKey(playingReleaseKey);
    }
  } else if (e.key === "l" || e.key === "L" || e.key === "ArrowRight") {
    e.preventDefault();
    skipSeconds(e.shiftKey ? 60 : 30);
  } else if (e.key === "j" || e.key === "J" || e.key === "ArrowLeft") {
    e.preventDefault();
    skipSeconds(e.shiftKey ? -60 : -30);
  } else if (e.key === "m" || e.key === "M") {
    e.preventDefault();
    audioEl.muted = !audioEl.muted;
    playerMuteBtn.textContent = audioEl.muted ? "🔇" : "🔊";
  } else if (e.key === "o" || e.key === "O") {
    if (playingReleaseKey) {
      const rel = releaseFor(playingReleaseKey);
      const openUrl = rel ? safeLinkUrl(rel.itemUrl) : "#";
      if (openUrl !== "#") {
        window.open(openUrl, "_blank", "noopener,noreferrer");
      }
    }
  } else if (e.key === "/") {
    e.preventDefault();
    setFiltersExpanded(true);
    tableSearchInput.focus();
  } else if (e.key === "?") {
    e.preventDefault();
    shortcutsModal.classList.toggle("hidden");
  }
});

// Shortcuts & Crate Modal Toggles
playerMarkBtn.addEventListener("click", () => {
  if (playingReleaseKey) {
    toggleMarkReleaseByKey(playingReleaseKey);
  }
});

openCrateBtn.addEventListener("click", () => {
  renderCrateList();
  crateModal.classList.remove("hidden");
});

closeCrateBtn.addEventListener("click", () => {
  crateModal.classList.add("hidden");
});

crateModal.addEventListener("click", (e) => {
  if (e.target === crateModal) {
    crateModal.classList.add("hidden");
  }
});

crateOpenAllBtn.addEventListener("click", () => {
  const items = Array.from(markedCrate.values());
  for (const item of items) {
    const openUrl = safeLinkUrl(item.itemUrl);
    if (openUrl !== "#") {
      window.open(openUrl, "_blank", "noopener,noreferrer");
    }
  }
});

crateCopyBtn.addEventListener("click", async () => {
  const urls = Array.from(markedCrate.values())
    .map((item) => safeLinkUrl(item.itemUrl))
    .filter((url) => url !== "#")
    .join("\n");
  if (!urls) return;
  try {
    await navigator.clipboard.writeText(urls);
    crateCopyBtn.textContent = "Copied!";
    setTimeout(() => {
      crateCopyBtn.textContent = "Copy URLs";
    }, 1500);
  } catch {
    // ignore
  }
});

crateClearBtn.addEventListener("click", () => {
  markedCrate.clear();
  saveCrateToStorage();
  updateCrateUI();
  resultsTbody.querySelectorAll<HTMLButtonElement>(".row-mark-btn").forEach((btn) => {
    btn.classList.remove("marked");
    btn.textContent = "☆";
  });
});

shortcutsHelpBtn.addEventListener("click", () => {
  shortcutsModal.classList.remove("hidden");
});

closeShortcutsBtn.addEventListener("click", () => {
  shortcutsModal.classList.add("hidden");
});

shortcutsModal.addEventListener("click", (e) => {
  if (e.target === shortcutsModal) {
    shortcutsModal.classList.add("hidden");
  }
});

// Start app
initApp();
