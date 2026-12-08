# UI Overhaul & Mobile Optimization Todo (`UI_TODO.md`)

This document tracks all desktop visual polish fixes and mobile responsive layout improvements for **BC Like2Like**, verified using the automated headless screenshot harness (`bun run screenshot`).

---

## 1. Desktop Visual Polish & Layout Fixes

### 1.1 Table Header & Column Alignment (`public/styles.css`, `public/index.html`)
- [x] **Fix `#` and `★` header misalignment:** `.results-table th` currently sets `text-align: left`, overriding `.col-play` and `.col-mark` due to CSS specificity (`0,1,1` vs `0,1,0`). Explicitly center `th.col-play` and `th.col-mark` so they sit directly above the Play and Star buttons.
- [x] **Align numeric and action columns:**
  - Center or right-align `th.col-tracks`, `td.col-tracks`, `th.col-duration`, and `td.col-duration` with `font-variant-numeric: tabular-nums` so numbers don't float awkwardly on the left edge of wide headers.
  - Center `th.col-link` and `td.col-link` over the `BC ↗` button.

### 1.2 `<select>` Dropdown Chevron Collision (`public/styles.css`)
- [x] **Prevent option text from overlapping the dropdown arrow:** In `.option-group select` and `.filter-select-sm`, long labels (like `★ Most Shared (Common across buyers)`) collide with the native dropdown arrow.
- [x] Apply `appearance: none`, a crisp custom SVG chevron background icon positioned at `right: 10px center`, `padding-right: 30px`, `white-space: nowrap`, `overflow: hidden`, and `text-overflow: ellipsis`.

### 1.3 Interactive Active Filter Chips (`public/app.ts`, `public/styles.css`)
- [x] **Replace plain text filter summary with removable chips:** Currently `#active-filters-summary` renders plain cyan text (e.g., `Tags: ambient` or `"dub"`).
- [x] Render interactive pill badges (`<button class="active-filter-chip">... <span>✕</span></button>`) for each active tag, track-count filter, shared-buyer threshold, and text search query so clicking any chip removes that specific filter immediately without opening the filter drawer.

### 1.4 Expanded Album Tracklist Drawer (`public/styles.css`, `public/app.ts`)
- [x] **Visually tether expanded tracklist sub-rows to their parent release:**
  - Add a `.expanded` class to `.release-row` when its track drawer is open and remove its bottom border so the parent row and `.album-tracks-drawer-row` read as a single unified unit.
  - Align `.album-tracks-drawer-row td` left padding with the Title column (`padding-left: 134px` on desktop) and add a subtle left guide border (`border-left: 3px solid var(--accent)`) when active.

### 1.5 Collapsible Discovery Options Container (`public/styles.css`)
- [x] **Frame the Options panel:** Wrap `.discovery-options` in a subtle recessed container (`background: var(--bg-main)`, `border: 1px solid var(--border-subtle)`, `border-radius: 8px`, `padding: 12px 14px`) so opening `⚙ Options ▾` feels like an intentional drawer rather than loose inputs.

### 1.6 Bottom Player Bar De-cluttering & Art Framing (`public/styles.css`)
- [x] **Fix `.shortcut-pills-hint` wrapping:** Make each shortcut pill `white-space: nowrap` (`display: inline-flex; align-items: center; gap: 4px`) so `kbd` and its label never wrap onto two stacked lines, and hide `.shortcut-pills-hint` below `1280px` so transport controls and volume have breathing room.
- [x] **Crisp cover art edges:** Add a subtle inner border (`1px solid rgba(255, 255, 255, 0.08)`) to `.row-art` and `.seed-art` so dark album art stands out cleanly against dark backgrounds.

---

## 2. Mobile Optimization (`@media (max-width: 768px)`)

### 2.1 Sticky Bottom Audio Player Overhaul (`public/styles.css`)
- [x] **Fix severe mobile player overlap:** Currently `.player-bar` uses `grid-template-columns: minmax(220px, 1fr) minmax(340px, 2fr) minmax(220px, 1fr)` (minimum `780px` wide) and fixed `--player-height: 82px`. On a `390px` mobile screen, `.player-meta` is crushed to `0px`, the `0:00` time label overlaps the album cover, and the right-side controls overflow off-screen.
- [x] **2-Deck Mobile Player Layout:**
  - Increase `--player-height` on mobile (or use `height: auto; padding: 10px 12px calc(10px + env(safe-area-inset-bottom))`) with a 2-row flex/grid layout:
    - **Top Row (Now Playing + Quick Actions):** `40×40` album cover + truncated track title & artist (`flex: 1; min-width: 0`) + compact `☆/★` Mark button & `BC ↗` link button.
    - **Bottom Row (Transport + Timeline):** Compact transport buttons (`⏮`, `-30s`, `▶/⏸`, `+30s`, `⏭`) + full-width seek slider and time labels (`0:00 / 0:48`).
  - Hide `.volume-control` and `.shortcut-pills-hint` on mobile viewports (mobile devices use hardware volume buttons and touch).

### 2.2 Mobile Header, Action Bar & URL Form (`public/styles.css`)
- [x] **Prevent `Test / Mock Mode` pill from wrapping into a tall vertical box:** Add `white-space: nowrap` and `flex-shrink: 0` to `.mock-toggle`.
- [x] **Clean up `.brand-row` and `.header-actions`:**
  - Keep `.brand-logo` and `h1` on a single line (`white-space: nowrap`), with `.brand-subtitle` wrapping cleanly below or hidden on very narrow screens.
  - Hide the desktop-only `#shortcuts-help-btn` (`⌨ Shortcuts`) on touch/mobile viewports.
  - Allow `.header-actions` buttons to wrap or fit cleanly in a compact row without overflowing the right edge.
- [x] **Stack `.url-input-group` on mobile:**
  - Currently `#bc-url-input` is squeezed to ~`50px` wide (`"http:"`) beside `⚙ Options` and `Explore Supporters`.
  - Make `.url-input-group` wrap so `.input-wrapper` takes `100%` width on row 1 (with `font-size: 16px` to prevent iOS auto-zoom), and `#toggle-options-btn` + `#explore-submit-btn` sit side-by-side (`flex: 1`) on row 2.
- [x] **Compact `.discovery-options` grid:** Use a 2-column grid on tablets/large phones (`<= 768px`) and 1-column on narrow phones (`<= 480px`).

### 2.3 Responsive Card View for Results Table (`public/styles.css`, `public/app.ts`)
- [x] **Eliminate horizontal table clipping on mobile:** Currently the 10-column table clips `ARTIST & LABEL`, `SHARED BUYERS`, `TRACKS`, `LENGTH`, `TAGS`, and `LINK` off-screen, and expanded tracklist drawers overflow horizontally.
- [x] **Transform `tr.release-row` into a responsive mobile card (`@media (max-width: 768px)`):**
  - Hide `.results-table thead` on mobile (and optionally provide a compact mobile sort control in the filter summary bar).
  - Style each `tr.release-row` as a self-contained CSS Grid card (`padding: 12px`, `border-bottom: 1px solid var(--border-color)`):
    - **Card Header / Main area:** Play button + Cover Art (`44×44`) + Release Title, Type Badge, Artist/Label, and Active Track (`♪ ...`) + Star button (`★`) at top-right.
    - **Card Meta Row:** Shared Buyers badge (`★ 9 buyers`), track count & duration (`4 tracks • 0:48`), `▾ Hide tracks` button, and `BC ↗` link button.
    - **Card Tags Row:** Wrapped tag pills (`max-width: 100%`).
- [x] **Mobile Expanded Tracklist Drawer (`.album-tracks-drawer-row`):**
  - Display `.album-tracks-drawer-row` and its `td` as block elements with `padding: 8px 12px 12px 12px` so `.album-tracklist` wraps cleanly inside the mobile viewport width with zero horizontal overflow.

### 2.4 Mobile Filter Drawer & Saved Crate Modal (`public/styles.css`)
- [x] **Filter Drawer (`#filter-collapsible-body`):**
  - Stack `.filter-top-row` and `.filter-group` vertically on mobile (`width: 100%`).
  - Make `.filter-text-input` (`Search Table`) `width: 100%` instead of hardcoded `240px`.
  - Wrap `.track-preset-buttons` and `.track-range-inputs` cleanly so `Min – Max` never clips off the right edge.
  - Stack `.tag-bar-row` vertically so `Filter by Tags: [Match ANY | Match ALL]` sits above the `#tag-cloud` pill list.
- [x] **Saved Crate Modal (`#crate-modal`):**
  - Wrap `.modal-header` and `.crate-header-actions` on mobile so `Open All in Tabs ↗`, `Copy URLs`, `Clear All`, and `✕` fit inside the modal card without clipping off the right side.
  - Ensure `.crate-item` action buttons (`Open ↗`, `✕`) remain visible and aligned within the card width.

---

## 3. Verification Workflow
- [x] Run `bun run screenshot` after implementing changes.
- [x] Visually inspect all 8 screenshots (`desktop-default.png`, `desktop-filters.png`, `desktop-crate.png`, `desktop-results.png`, `mobile-default.png`, `mobile-filters.png`, `mobile-crate.png`, `mobile-results.png`) via the `read` tool to confirm zero text collisions, zero horizontal clipping, and clean visual hierarchy.
