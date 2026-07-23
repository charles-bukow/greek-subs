# greeksubs.net Stremio Addon

A Stremio **subtitles** addon that scrapes [greeksubs.net](https://greeksubs.net).

## How it works

### Finding the right subtitle table (movies vs. series)
- **Movies**: `https://greeksubs.net/view/{imdbId}/{any-slug}` renders the subtitle
  table directly.
- **Series**: an id like `tt11198330` is often a *show landing page* with Season
  tabs (`id="sessaon1"`, `sessaon2`, ...). We find the anchor matching
  `Season {S} Episode {E}` inside the right tab, follow it to that episode's own
  `/view/{episodeId}/...` page, and parse the subtitle table there.

### The actual download is a 3-step, session-gated flow (not a plain GET)
1. `GET /view/{itemId}/...` → sets a `PHPSESSID` cookie, embeds a one-time
   `secCode` in the page (must come from the **same** request as the cookie —
   mixing a secCode from one session with a different session's cookie gets
   silently rejected).
2. `GET /dll/{subId}/{delay}/{secCode}` → an intermediate "gate" page (same cookie).
3. `POST /dll/{subId}/{delay}/{secCode}` with that cookie and body:
   `langcode={el|en}&uid={itemId}&output={filename}.srt&dll=1`
   → this response body is the actual `.srt` file.

Since Stremio only ever does a plain `GET` on subtitle URLs it's given, our
server does this whole dance itself and proxies the result: `/subtitles/...`
returns links pointing at **our own** `/download/{subId}.srt?...` route, which
performs the live 3-step flow and streams the bytes back.

### Stremio's real request URL shape
Stremio appends player metadata as an extra path segment, e.g.:
```
/subtitles/series/tt11198330:3:1/filename=Show.S03E01...mkv&videoHash=....json
```
The route matches both this and the plain `/subtitles/type/id.json` form.

### Ranking results (like premium subtitle addons do)
Stremio tells us the exact filename that's playing (via that extra path
segment). We use token-overlap scoring (`src/matching.js`) — weighted toward
quality-defining tokens like resolution, source (WEB-DL/BluRay/HDTV), codec
(x264/x265), and audio (DDP5.1/Atmos) — to rank the release that best matches
what's actually playing above ones that just happen to have more downloads.
Ties fall back to community download count. This mirrors how OpenSubtitles-
style addons rank by moviehash/release similarity, minus the hash (greeksubs.net
doesn't expose one) — filename similarity is the next best signal.

### Greek-only by default
This addon parses/returns only Greek (`el`) subtitles by default, since
that's what it's for. Change via `LANGS=el,en` env var if you ever want more.

## Stability features (for hosting this for family use)

Running this for more than just yourself changes the failure modes that
matter — a single stuck request or an IP-block from too many parallel
scrapes shouldn't take the whole thing down for everyone. This addon has:

| Feature | Why |
|---|---|
| **Per-request timeout** (`REQUEST_TIMEOUT_MS`, default 15s) | A slow/hanging greeksubs.net response can never hang a Stremio player forever. |
| **Automatic retries with backoff** (2 retries, skipped for 4xx) | Transient network blips or momentary 5xx don't surface as a failed subtitle search. |
| **Concurrency limiter** (`MAX_CONCURRENT_REQUESTS`, default 3) | Several family members clicking play at once can't hammer greeksubs.net into rate-limiting or blocking your server's IP. Requests queue instead of firing all at once. |
| **Subtitle content cache** (6h TTL) | If two people watch the same episode, the second person gets an instant cached `.srt` instead of us re-scraping live. |
| **Page cache** (10 min TTL) | Repeated searches for the same title don't re-fetch the listing page every time. |
| **`unhandledRejection`/`uncaughtException` handlers** | Logs unexpected errors instead of crashing the whole server. |
| **Never returns HTTP 500 to Stremio for scraping failures** | A scrape failure returns `{"subtitles": []}` (no results) instead of an error, so it doesn't look "broken" in the UI — it just shows no subtitles that time. |
| **`server.requestTimeout` / `headersTimeout` / `keepAliveTimeout`** | Prevents slow or hung client connections from slowly exhausting server resources. |
| **Graceful shutdown on SIGTERM/SIGINT** | `systemctl restart` / `docker stop` finish in-flight requests instead of hard-killing them. |
| **`/health` endpoint** | For uptime monitors and for a quick look at cache hit rates / concurrency load. |
| **HTML-response detection on download** | If greeksubs.net ever silently rejects a download (returns the normal page instead of a file), we detect it and fail cleanly rather than handing Stremio a fake `.srt` full of HTML. |
| **Stremio-level response caching** (`cacheMaxAge`/`staleRevalidate`/`staleError`) | Official Stremio SDK mechanism — tells the Stremio client itself to cache subtitle results, so reopening the same episode doesn't even hit our server again for up to an hour. This is the single biggest lever for perceived speed. |
| **gzip compression** (`compression` middleware) | Faster transfer, especially over WAN if hosted remotely. |
| **Greek encoding safety net** (`iconv-lite`) | Some older Greek subtitle uploads are saved in legacy `windows-1253`, not UTF-8 — a common source of garbled ("mojibake") text. We detect invalid UTF-8 byte sequences and auto-convert from `windows-1253` before serving. |

Check `/health` any time to see how it's doing:
```bash
curl http://127.0.0.1:7000/health
```
```json
{
  "status": "ok",
  "uptimeSeconds": 3820,
  "pageCache": { "hits": 41, "misses": 12, "keys": 9 },
  "subtitleCache": { "hits": 6, "misses": 3, "keys": 3 },
  "concurrency": { "active": 0, "pending": 0, "max": 3 }
}
```

## Branding & landing page

Visiting the addon's root URL (`{PUBLIC_URL}/`) now shows a proper install
page instead of a plain redirect: logo, a one-click "Add to Stremio" deep
link, a copy-manifest-URL button, and live stats pulled from `/health`.

The addon's logo/background (shown in Stremio's own addon card/catalog) are
now self-hosted SVGs (`/assets/logo.svg`, `/assets/background.svg`) — a Greek-
flag-striped badge — instead of depending on greeksubs.net's small favicon.

**Worth knowing**: Stremio's actual subtitle-picker UI (the list you see when
you click the CC icon during playback) is entirely controlled by Stremio
itself — an addon can't restyle that. What an addon *can* control is its
manifest (logo/background/description shown in the addon catalog) and any
pages the addon's own server serves, which is what's covered above.

## Project layout

```
index.js               Express server: manifest, /subtitles, /download proxy, /health
src/scraper.js          Scraping + the cookie-aware 3-step download flow + caching/retry/limiting
src/langs.js             Maps <img alt="el|en"> to ISO 639-2 (ell/eng) for Stremio
src/matching.js           Release-quality scoring so the best-matching subtitle ranks first
src/landing.js            Self-hosted logo/background SVGs + the install landing page
ecosystem.config.js      PM2 config (auto-restart)
Dockerfile / docker-compose.yml   Container-based hosting option
```

## Running it

### Fixed port/URL — just run `npm start`
This project ships with a `.env` file (loaded automatically) fixing the
port to **7001** and `PUBLIC_URL` to `http://192.168.2.223:7001` — chosen
specifically to never collide with another addon already using port 7000 on
this network. You no longer need to type `PORT=... PUBLIC_URL=... npm start`
every time — a plain:

```bash
npm install
npm start
```

...always boots on the same port with the same install URL. The startup
banner prints the exact URL to use in Stremio every time, so a mismatch is
obvious immediately instead of discovered later:

```
─────────────────────────────────────────────────────
greeksubs.net addon running
  Local:   http://127.0.0.1:7001/manifest.json
  Install: http://192.168.2.223:7001/manifest.json
  ^ Use the "Install" URL above in every Stremio device.
    If a device already has a different port saved, remove
    that old install and re-add it with this exact URL.
─────────────────────────────────────────────────────
```

**If your Fedora box's LAN IP ever changes** (e.g. after a router replacement,
or if you never set a static/reserved IP and it happens to get reassigned),
edit the single line in `.env` — `PUBLIC_URL=http://<new-ip>:7001` — instead
of remembering to type it as an env var. Then reinstall the addon on each
device with the new URL.

**Each Stremio device (Fedora desktop, Shield, phone, etc.) needs its own
separate install.** Installing it in one app does not push it to another
device — every device needs the exact same manifest URL pasted in individually.

### Overriding for one-off testing
Any value in `.env` can still be overridden per-run without editing the file,
e.g. to temporarily test on a different port:
```bash
PORT=7002 PUBLIC_URL=http://192.168.2.223:7002 npm start
```

### Option B — PM2 (optional, for later: auto-restart + start-on-boot)
Not needed right now since plain `npm start` with the fixed `.env` config
above covers day-to-day use — but worth switching to eventually so the addon
survives reboots/crashes without you needing to manually run `npm start`
again each time.

PM2 auto-restarts the process if it ever crashes, and can auto-start it on
boot — good for a home server your family relies on.

```bash
npm install -g pm2
npm install
# edit ecosystem.config.js -> set PUBLIC_URL to your real LAN IP or domain
pm2 start ecosystem.config.js
pm2 save
pm2 startup     # follow the printed instructions to enable start-on-boot
```

Useful commands:
```bash
pm2 status
pm2 logs greeksubs-addon
pm2 restart greeksubs-addon
```

### Option C — Docker
```bash
# edit docker-compose.yml -> set PUBLIC_URL to your real LAN IP or domain
docker compose up -d
docker compose logs -f
```
`restart: unless-stopped` means it comes back automatically after a reboot
or crash, and the built-in `HEALTHCHECK` hits `/health` every 30s so
`docker ps` will show if it's unhealthy.

## Sharing it with family

1. Pick **one** hosting option above and set `PUBLIC_URL` to something every
   family member's Stremio can actually reach:
   - Same house / same LAN → your server's LAN IP, e.g. `http://192.168.1.50:7000`
   - Different networks / remote family → you'll need a real public URL
     (port-forwarding + dynamic DNS, a reverse-proxy with a domain, or a
     small VPS). Note some Stremio clients (mobile/web) require **https://**
     for non-local addons — plain `http://` may only work for Desktop.
2. Everyone installs it the same way: Stremio → Addons → paste
   `{PUBLIC_URL}/manifest.json` → Install.
3. Watch `/health` and your terminal/`pm2 logs`/`docker compose logs` for the
   first few days to confirm the concurrency limiter and caching are keeping
   things smooth under real multi-person load. Bump `MAX_CONCURRENT_REQUESTS`
   up a bit if it feels slow with many simultaneous users, or down if
   greeksubs.net starts rate-limiting you.

## Known limitations

1. **Anonymous session sufficiency** — currently confirmed working with an
   anonymous session (no login) for at least Greek subtitles on series content.
2. **"Season Complete Pack" entries** (ids like `greekmtdb:season:226307:1`)
   are intentionally not wired up — Stremio doesn't have a season-pack
   subtitle concept, only per-episode.
3. **Single-instance caches** — the page/subtitle caches are in-memory, so if
   you ever scale to multiple server instances behind a load balancer, each
   instance caches independently (fine for a family-scale single server; would
   need a shared cache like Redis if scaled further).
4. **Individually corrupted uploads on greeksubs.net** — confirmed by
   reproducing it live: some specific subtitle uploads on the site itself
   return a correctly-sized but entirely empty/zero-byte file (manually
   downloading the same subtitle through a browser fails identically — this
   is not an addon bug). The addon detects this automatically and fails that
   one subtitle cleanly rather than silently handing Stremio a broken file.
   If a subtitle you pick does nothing in the player, check the server logs —
   if it says "appears to be corrupted/empty on greeksubs.net itself," just
   pick a different upload for that title from the subtitle list.
