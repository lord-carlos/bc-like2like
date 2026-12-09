# Optimization TODO

Follow-up performance work after the shared Bandcamp response cache landed.

Suggested order: **1 → 2 → 3 → 4 → 5 → 6**. Each item is independent; each one should leave `bun test` and `bunx tsc --noEmit` green.

---

## 1. Increase progressive-details batching

**Why:** Tag/tracklist loading makes one sequential `/api/details` request per batch. The server already accepts up to 20 items, but the client sends only 8.

- [x] In `public/app.ts`, raise `loadProgressiveDetails()` `batchSize` from `8` to `20`.
- [x] In `src/bandcamp.ts`, raise the details request concurrency in `fetchBatchReleaseDetails()` from `5` to `8`.
- [x] Keep the existing generation/cancellation checks intact.
- [x] Avoid the duplicate final `applyFiltersAndRender()` when the last batch already rendered.

**Done when:** an 80-release search uses 4 detail batches instead of 10, and a 200-release search uses 10 instead of 25, with the same tags/tracklists.

---

## 2. Debounce and coalesce filter rendering

**Why:** Every keystroke and every progressive-details batch calls `applyFiltersAndRender()`, which re-filters, re-sorts, rebuilds the tag cloud, rewrites every table row, and calls `history.replaceState`.

- [x] Debounce the `#table-search-input` handler by ~150 ms.
- [x] Do not rebuild the tag cloud for text/sort/min-track/min-buyer changes; only rebuild it when tags or tag selection change.
- [x] Persist history filters only on actual filter changes, not after progressive-details renders.
- [x] Optionally coalesce progressive-details renders with `requestAnimationFrame` so bursts collapse into one render.
- [x] Make sure the final render after the last details batch is never skipped.

**Done when:** typing in the table filter does not cause redundant full renders, and progressive loading does not rewrite history state on every batch.

---

## 3. Compress and cache static assets

**Why:** `/app.js` is ~30 KB minified and `styles.css` is ~32 KB, both served with `no-cache` and no ETag. Repeat visits re-download ~62 KB. Explore JSON responses can also be hundreds of KB to over 1 MB.

- [ ] Add a Traefik compression middleware in `docker-compose.yml`:
  - `traefik.http.middlewares.bc-like2like-compress.compress=true`
  - attach it to the router via `traefik.http.routers.bc-like2like.middlewares`
- [ ] Add ETag support for `/app.js` and `/styles.css` in `src/server.ts`, returning `304 Not Modified` on a matching `If-None-Match`.
- [ ] Keep `Cache-Control: no-cache` for assets that can change; use the ETag for revalidation.
- [ ] If running without Traefik, consider gzip for large JSON responses and static assets (with `Vary: Accept-Encoding`).

**Done when:** repeat page loads return `304` for unchanged JS/CSS, and compressed responses are served when the client advertises gzip/br support.

---

## 4. Stop rebuilding the whole table for small state changes

**Why:** `renderTableRows()` rebuilds every row on play/pause, mark/unmark, and expand/collapse. With 80–200 rows plus drawers, this is the largest remaining DOM cost.

- [ ] Update only the affected row when playback starts/stops or the active track changes.
- [ ] Update only the star state for mark/unmark instead of re-rendering the table.
- [ ] Insert/remove only the affected drawer row for expand/collapse.
- [ ] Keep `scrollPlayingRowIntoView()` working after targeted updates.
- [ ] Preserve the existing behavior where playing a multi-track release auto-expands its drawer.

**Done when:** play/pause and marking rows do not rebuild the entire `#results-tbody`.

---

## 5. Small hygiene wins

- [ ] Cap the client-side `searchResultCache` at ~20 entries (LRU or simple insertion-order eviction).
- [ ] In `updateCrateUI()`, only call `renderCrateList()` when the crate modal is open; render it when the modal opens.
- [ ] Add an `AbortController` to autocomplete requests and abort the previous request when the input changes.
- [ ] Require at least 2 characters before calling `/api/search`.

**Done when:** long sessions don’t grow the client result cache unbounded, hidden crate DOM is not rebuilt on every play/mark, and autocomplete does not issue wasted requests.

---

## 6. Warm up the frontend bundle at server startup

**Why:** In production the frontend is built lazily on the first `/app.js` request, so the first visitor pays `Bun.build` latency.

- [ ] In `startServer()` in `src/server.ts`, trigger `getFrontendJs()` in the background after the server starts listening.
- [ ] Do not block startup or request handling on the warmup.
- [ ] Log a warning if warmup fails, and let the normal request path retry.
- [ ] Make sure dev mode still rebuilds per request and does not serve a stale bundle.

**Done when:** the server logs that it is listening immediately, and the first `/app.js` request after startup does not pay the build cost.

---

## Verification

Run these after each item:

```sh
bun test
bunx tsc --noEmit
```

Then run the screenshot harness for UI-affecting changes:

```sh
bun run screenshot --scenario default
bun run screenshot --scenario history
```

Also manually verify with a large result set:

- [ ] Search with ~120 or 200 max results.
- [ ] Confirm tags/tracklists finish loading with fewer network requests.
- [ ] Confirm play/pause, mark/unmark, and expand/collapse still work after targeted row updates.
- [ ] Confirm Back/Forward still restores results and filters.
- [ ] Confirm repeat page loads return cached/compressed static assets.
