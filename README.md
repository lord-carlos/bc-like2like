# BC Like2Like

Discover Bandcamp tracks and albums bought by the same people who supported a release you love.

## Quick Start (Local Development & Offline Mock Mode)

### 1. Start in Offline Test / Mock Mode (Zero calls to Bandcamp)
To test the entire UI, table filtering, progressive tag loading, and audio player shortcuts completely offline with synthesized audio:

```bash
bun run mock
```
Then open **http://localhost:3000** in your browser.
- Mock mode automatically loads a realistic 12-release dataset with multi-track albums, singles, tags, and seekable offline WAV audio.
- You can also toggle **Test / Mock Mode** or click **Load Test Data** at any time in the top-right header of the web UI, or append `?mock=1` to the URL.

### 2. Start in Live Mode
```bash
PORT=3000 bun run start
```
*(Without `PORT=3000`, the server defaults to port `80` to match the Traefik `docker-compose.yml` configuration.)*

---

## Docker Compose (with Traefik)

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

---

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
