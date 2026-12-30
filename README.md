# <img src="public/icon.svg" alt="BC Like2Like icon" width="28" height="28" align="top" /> BC Like2Like

Discover Bandcamp tracks and albums bought by the same people who supported a release you love.

Paste a Bandcamp track or album URL, sample its supporters, and surface the music hiding in their collections.

![BC Like2Like showing real results for NNMS82 by nonymous](docs/screenshot.png)

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| **`K`** or **`Space`** | Play / Pause current track (or start first row in table) |
| **`L`** or **`→`** | Fast-forward **+30s** |
| **`J`** or **`←`** | Rewind **-30s** |
| **`;`** or **`↓`** | Next track in current album, then next release in filtered table |
| **`H`** or **`↑`** | Previous track in filtered table |
| **`P`** | Mark / unmark current release into Saved Crate |
| **`Shift + L`** / **`Shift + J`** | Skip **+60s** / **-60s** |
| **`M`** | Mute / Unmute |
| **`O`** | Open currently playing release on Bandcamp |
| **`/`** | Focus table search/filter input |
| **`?`** | Toggle keyboard shortcuts overlay |

## Quick Start

Run the app offline with realistic mock data and synthesized audio:

```bash
bun run mock
```

Or run it live against Bandcamp:

```bash
bun run dev
```

Then open **http://localhost:3000** and paste a Bandcamp track or album URL.

- **Mock mode** never calls Bandcamp and is ideal for testing the UI.
- **Live mode** fetches real supporters and their collections from Bandcamp.
- Run `bun run dev:mock` for watch mode with the offline dataset.
- The **Test / Mock Mode** toggle and **Load Test Data** button only appear when started with `bun run dev` or `bun run mock`; they are hidden in `bun run start` and release builds.
- Mock data (`mock: true` or `?mock=1`) and `/api/mock-audio` are served only by servers started with `--mock` or `--dev`. Elsewhere the flag is ignored and `/api/mock-audio` returns `404`.
- Every search updates the URL, so **Back / Forward** restores previous results and searches can be bookmarked or shared.
- Set `PORT` to override the default port (`3000`).

## Bandcamp Rate Limiting

All Bandcamp API traffic stays on the server. Outbound requests share a process-wide pacer, so concurrent searches cannot burst past the configured rate. Bandcamp `429` responses trigger a shared cooldown, while network errors, timeouts, `408`, and `5xx` responses use bounded exponential backoff with jitter. The waiting queue is bounded and excess calls fail fast. Response bodies are fully buffered (up to a byte cap) before releasing their concurrency slot, and both body reads and retry backoff are covered by cancellation/deadline checks.

Defaults:

- **5 requests/second**
- **24 concurrent outbound requests**
- **128 queued outbound calls** (excess calls fail fast)
- **4 retries** after the initial attempt
- **500 ms** initial retry delay, capped at **15 seconds**
- **30 seconds** maximum shared cooldown after a Bandcamp `429`
- **15 seconds** per attempt, including response body reads
- **60 seconds** overall deadline for a fetch/retry operation
- **55 seconds** overall deadline for an explore/details/search operation
- **8 MiB** maximum buffered Bandcamp response body

Override these with `BANDCAMP_REQUESTS_PER_SECOND`, `BANDCAMP_MAX_CONCURRENT_OUTBOUND`, `BANDCAMP_MAX_OUTBOUND_QUEUE_SIZE`, `BANDCAMP_MAX_RETRIES`, `BANDCAMP_RETRY_BASE_MS`, `BANDCAMP_RETRY_MAX_MS`, `BANDCAMP_RATE_LIMIT_COOLDOWN_MS`, `BANDCAMP_REQUEST_TIMEOUT_MS`, `BANDCAMP_RETRY_DEADLINE_MS`, `BANDCAMP_OPERATION_TIMEOUT_MS`, and `BANDCAMP_RESPONSE_MAX_BYTES`.

The inbound per-IP API limits are configurable with `API_RATE_LIMIT_WINDOW_MS`, `API_RATE_LIMIT_EXPLORE`, `API_RATE_LIMIT_DETAILS`, `API_RATE_LIMIT_SEARCH`, `API_RATE_LIMIT_MOCK_AUDIO`, and `API_RATE_LIMIT_APP_JS`.

### Request validation and admission

`POST /api/explore` accepts only a JSON object with a Bandcamp `url` and optional `supporterMode` (`recent` or `random`), `sortOrder` (`most_shared`, `newest`, or `random`), boolean `mock`, and integer `fanCount` (1–120), `freshnessCount` (5–250), and `maxResults` (10–300). `POST /api/details` accepts a non-empty `items` array (at most 20 unique entries), each with a canonical `a<id>`/`t<id>` `key` and Bandcamp `itemUrl`, plus an optional boolean `mock`. Unknown fields, malformed JSON, and invalid URL schemes/hosts return `400`; bodies over 16 KiB (explore) or 64 KiB (details) return `413`.

Rate identities are bounded by `API_RATE_LIMIT_MAX_CLIENTS` (default 10,000 route/client buckets). The process also enforces `API_MAX_CONCURRENT_REQUESTS` (default 64) across all routes. Requests beyond that limit are not queued: they receive `503` with a structured `APP_OVERLOADED` error and `Retry-After`, controlled by `API_OVERLOAD_RETRY_AFTER_SECONDS` (default 1).

Forwarded client addresses are ignored by default. If running behind a reverse proxy, set `API_TRUSTED_PROXIES` to a comma-separated allowlist of exact proxy IPs or CIDRs (for example, the Traefik container IP or its Docker network range). Only then will `X-Forwarded-For` be used, walking from the trusted socket peer to the first untrusted hop. Invalid forwarded chains fall back to the socket address.

The frontend shows spinners while calling this app's backend, retries transient backend failures twice, and displays a specific warning when Bandcamp is throttling requests. Already-loaded results remain visible if background release-detail loading is interrupted.

## Bandcamp Caching

The server keeps an in-memory, byte-budgeted cache of low-level Bandcamp calls: release pages, supporter lists, fan collections, release details, and search results. This makes reloads and similar searches much cheaper without re-crawling supporter collections.

Defaults:

- **256 MB total** for all cached Bandcamp responses
- **6 hours** for collectors, fan collections, and release details
- **12 hours** for release pages
- **2 hours** for autocomplete search results

Collector, fan-collection, and search entries use stale-while-revalidate: expired data is served immediately while one background request refreshes it. Stale data remains available for up to **1 hour** by default, configurable with `BANDCAMP_CACHE_STALE_TTL_MS`. Parser and upstream failures are never cached as successful empty results.

Override cache settings with `BANDCAMP_CACHE_MAX_BYTES`, `BANDCAMP_CACHE_MAX_ENTRIES`, `BANDCAMP_CACHE_TTL_MS`, `BANDCAMP_PAGE_CACHE_TTL_MS`, `BANDCAMP_SEARCH_CACHE_TTL_MS`, and `BANDCAMP_CACHE_STALE_TTL_MS`. The cache is per server process and is lost on restart.

## Docker Compose

1. Copy `.env.example` to `.env` and fill in your Traefik host variables:

   ```env
   TRAEFIK_HOST=bc.yourdomain.com
   TRAEFIK_BASEDOMAIN=yourdomain.com
   TRAEFIK_CERTRESOLVER=letsencrypt
   ```

2. Build and start the container:

   ```bash
   docker compose up -d --build
   ```

The container runs as an unprivileged user, listens on port `8080`, and joins the external `traefik-net` network.
