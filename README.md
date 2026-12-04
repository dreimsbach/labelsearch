# Label Release Tracker

Personal web app that checks your record labels for new releases every day. Open the page and you see what came out, with "New" marking everything found since your last visit. Primary sources: **Deezer** and **MusicBrainz** (optional **Discogs** for vinyl-only labels), enriched with **iTunes** (Apple Music links, genre) and **Cover Art Archive**.

It is a single-user app without its own login: run it behind a reverse proxy with Basic Auth or in a private network.

## Features

- Daily background refresh (default 06:00 Europe/Berlin, configurable) with catch-up after downtime; the page shows the latest results immediately
- Each refresh checks only the last N days (default 7, max 31) and adds what it finds; releases stay in the feed for 90 days (`FEED_RETENTION_DAYS`), so the list grows into a history without ever scanning a whole year
- `New` badges for releases found since your last visit, plus `updated …` / `next refresh …` info
- `Refresh now` for an on-demand run (progress shown, previous results stay visible until it finishes)
- Label list and settings stored on the server (`data/state.json`), so every browser/device sees the same feed
- Label import from file: `Add from file` (extend the list) or `Replace from file` (swap the list), plus export, single add/remove and `Clear all`
- Label management with MusicBrainz MBID resolution (exact name matches only); labels without a match are kept by name (dashed chip) and still searched on Deezer/Discogs
- `Special search`: its own panel for one-off searches of any label (last 1–365 days or a whole year, own source chips). It never changes the feed, the label list or the daily settings; a running refresh keeps going. The label is searched by the name you type, and `Add label to feed` puts it on the list if you want to keep it.
- `Check last days` field (1–31, default 7)
- Country dropdown (default `DE`, iTunes storefront with `US` fallback)
- Source toggle chips (multi-select, one row):
  - `Deezer` (default on): fast, best coverage for new digital releases
  - `MusicBrainz` (default on): curated, exact label IDs
  - `Discogs` (default off): for vinyl labels; small vinyl labels like Smallville are often listed a day before release. Needs server credentials: `DISCOGS_TOKEN` or `DISCOGS_CONSUMER_KEY` + `DISCOGS_CONSUMER_SECRET`.
- Duplicate releases across sources and labels are merged into one card (title + artist, featured artists and ` - EP` suffixes tolerated, dates within 14 days)
- Partial failures are shown per label and source; one failing source never hides results of the others
- Server-side provider cache (persisted to `data/cache.json`): a repeated search is answered almost instantly
- Release grid with cover, artist, title, release date, genres (1-3), styles (Discogs), label(s)
- Apple Music desktop-app deep links (`music://`) for artist + album when available, otherwise a copy `Artist + Album` button
- Import format: line-based TXT/CSV, comment lines start with `#`; export uses the same format
- Responsive UI for desktop/tablet/mobile
- Collapsible on-page instruction section explaining workflow and import format

## How the search works

Per label, all selected sources run in parallel:

- **Deezer**: `label:"<name>"` album search (for names ending in `Records`, `Music`, `Ltd.` etc. also with the short name, because Deezer's phrase search for `Smallville Records` finds nothing when the albums are labelled `Smallville`), walked newest-ingested first (Deezer ids grow over time). Album details are checked for an exact label match (after removing words like `Records`/`Ltd.`) and the date window. The walk stops after 10 albums released more than 180 days before the window, which is usually 20-40 requests per label. Album lookups that fail are retried once at the end; if they still fail, the label shows a Deezer source problem instead of silently missing a release. If Deezer's label search returns nothing at all (checked against a large label), every label shows a Deezer source problem saying so instead of an empty result.
- **MusicBrainz**: `laid:<MBID> AND date:[from TO to]`, only exact dates in `Days` mode.
- **Discogs**: exact label id (via MusicBrainz URL relation or exact name), label release listing filtered by year, then release details for the exact date.

Every provider has its own rate limiter (Deezer 40/5 s, MusicBrainz 1/1.1 s, iTunes 20/min, Discogs 55/min with token, 22/min without). Throttling responses pause that provider and are retried with `Retry-After`/backoff.

Measured on 2026-11-13 (four releases out that day on Erased Tapes, Nonesuch, Latency, CINTH): Deezer + MusicBrainz found 3/4 in ~21 s for all four labels; the old Discogs-only mode found 0/4. CINTH's EP is only on Apple Music, whose label API needs a paid Apple Developer account.

A full refresh of a 66-label list took ~4.6 min on a cold cache with 0 failures; since it runs in the background, the page itself always loads instantly.

## Tech Stack

- Frontend: React + TypeScript + Vite
- Backend: Node.js + Express + TypeScript
- Testing: Vitest
- Container: Docker (multi-stage) + docker-compose

## Project Structure

- `src/`: frontend app and UI components
- `server/`: API, provider integrations, matching logic
- `shared/`: shared API/types between frontend and backend
- `docs/SPEC.md`: product + technical specification
- `AGENTS.md`: persistent maintenance rules (docs/deploy sync requirements)

## Quick Start

### Prerequisites

- Node.js 22+
- npm

### Install

```bash
npm install
```

### Development

```bash
npm run dev
```

- Frontend: `http://localhost:5173`
- Backend API in dev (proxied by Vite): `http://localhost:8787`

#### Local run with Discogs credentials

The app reads its configuration only from environment variables, it does not load `.env` files itself.

1. Put the credentials in a `.env` file in the repo root (ignored by git and Docker builds):

   ```bash
   # .env
   DISCOGS_CONSUMER_KEY=...
   DISCOGS_CONSUMER_SECRET=...
   ```

2. Export it and start the dev server (in every new terminal):

   ```bash
   cd labelsearch
   set -a; source .env; set +a
   SCHEDULE_TIME=off npm run dev
   ```

3. Open `http://localhost:5173`. When Discogs is switched on in the settings, the hint "Discogs needs credentials" must not appear, otherwise the variables did not reach the server.

`SCHEDULE_TIME=off` keeps the server from starting a catch-up refresh right away when the local `data/state.json` is older than the last scheduled time. Refreshes then only run via "Refresh now".

### Quality Checks

```bash
npm run check
npm run test
npm run build
```

### Production (without Docker)

```bash
npm run build
npm start
```

App/API run on `http://localhost:8787`.

## Docker

### Build and Run

```bash
docker compose up --build
```

Then open `http://localhost:8787`.

Image build/runtime uses `node:22-alpine` (multi-stage) to keep the final container smaller.

Persistent data lives in `/app/data`; `docker-compose.yml` mounts the named volume `labelsearch-data` there so it survives restarts:

- `state.json` (`STATE_FILE_PATH`): label list, settings, latest results
- `cache.json` (`CACHE_FILE_PATH`): provider cache

The daily refresh time is set with `SCHEDULE_TIME` / `SCHEDULE_TIMEZONE` in `docker-compose.yml`. For the Discogs source, uncomment `DISCOGS_CONSUMER_KEY` + `DISCOGS_CONSUMER_SECRET` (key and secret of your app under Discogs → Settings → Developers) or `DISCOGS_TOKEN` there. A cold daily refresh with Discogs takes about 15–20 minutes for ~65 labels (Discogs allows 60 requests per minute), later runs a few minutes.

### Health Check

```bash
curl http://localhost:8787/api/health
```

### GitHub Actions (Docker Hub Push Only)

The repository includes a workflow at `.github/workflows/dockerhub-push.yml` that:

- runs on pushes to `main`, on git tag pushes, and manually via `workflow_dispatch`
- builds the Docker image
- pushes to Docker Hub only (no server deploy step)
- publishes tags:
  - `drmsbh/labelsearch:latest` for `main`
  - `drmsbh/labelsearch:<git-tag>` for git tag pushes (for example `v1.2.0`)

Docker image name is configured in the workflow via `IMAGE_NAME` (currently `drmsbh/labelsearch`).

Required GitHub repository secrets:

- `DOCKERHUB_USERNAME`
- `DOCKERHUB_TOKEN`

## Environment Variables

- `PORT` (default: `8787`)
- `NODE_ENV` (default: `production` in container)
- `MB_USER_AGENT` (optional; defaults to the neutral placeholder `example-app/0.0.0`)
- `LOG_FILE_PATH` (optional; default `./logs/app.log`)
- `DISCOGS_TOKEN` (optional; personal Discogs token, needed for the Discogs source unless key + secret are set)
- `DISCOGS_CONSUMER_KEY` / `DISCOGS_CONSUMER_SECRET` (optional; consumer key and secret of a Discogs app, used when no token is set)
- `DISCOGS_USER_AGENT` (optional; defaults to the neutral placeholder `example-app/0.0.0`)
- `CACHE_FILE_PATH` (optional; default `./data/cache.json`, `/app/data/cache.json` in the container; set to an empty value to keep the cache in memory only)
- `STATE_FILE_PATH` (optional; default `./data/state.json`, `/app/data/state.json` in the container): label list, settings and latest results
- `SCHEDULE_TIME` (optional; default `06:00`; `off` disables the daily refresh)
- `SCHEDULE_TIMEZONE` (optional; default `Europe/Berlin`): timezone for the schedule and the date window of feed runs
- `FEED_RETENTION_DAYS` (optional; default `90`, minimum `7`): how long releases stay in the feed after their release date
- Default User-Agents deliberately contain no traceable data (no e-mail, repo link, URL or name). Set your own value via env only if you want to.
- Discogs credentials are server configuration (`DISCOGS_TOKEN`, or `DISCOGS_CONSUMER_KEY` + `DISCOGS_CONSUMER_SECRET`); the API still accepts a per-request `discogsToken` override.

## API Endpoints

- `GET /api/health`
- `GET /api/labels/search?q=<term>&limit=<n>`
- `GET /api/feed` (labels, settings, latest snapshot, run progress, schedule)
- `PUT /api/feed/config` (`{ labels?, settings? }`)
- `POST /api/feed/run` (start a refresh now)
- `GET /api/feed/status` (run progress only, used for polling)
- `POST /api/releases/stream` (special search, NDJSON event stream; does not touch the feed)
- `POST /api/releases/search` (special search, single JSON response)

Special-search request body: `{ labels: [{ name, mbid? }], timeMode, timeValue, country, sources: ["deezer","musicbrainz","discogs"], timezone, discogsToken? }`. The legacy `sourceMode` field is still accepted.

Request/response details are documented in [docs/SPEC.md](docs/SPEC.md).

## Notes

- Discogs tokens are sent as `Authorization` header and redacted from errors/logs.
- If enrichment (iTunes, Cover Art Archive) fails, releases are still shown.
- Cover priority: Deezer -> Discogs -> Cover Art Archive -> iTunes. Apple artwork URLs are normalized to a high-resolution variant.
- Year searches (special search `Whole year`, or API `timeMode: "year"`) for old years cannot use the Deezer early stop and are capped at 400 album lookups per label.
- Server writes structured logs to console and file (`LOG_FILE_PATH`, default `logs/app.log`).

## Changelog

### 2026-12-04 (Release v0.6.0)

- Release `v0.6.0` (package version `0.6.0`) containing the Deezer label search outage report, Discogs app key/secret support with correct label ids and year-sorted listings, and the `.env` handling for local credentials below.

### 2026-12-04 (Local credentials)

- `.env` files are ignored by git and Docker builds, so local credentials (e.g. Discogs key and secret) can live in the repo root. Quick Start shows how to load them for `npm run dev`.

### 2026-12-04 (Discogs)

- Discogs works with the key and secret of a Discogs app (`DISCOGS_CONSUMER_KEY`, `DISCOGS_CONSUMER_SECRET`), no personal token needed.
- Discogs found the wrong label for names like `Smallville`, `Erased Tapes` or `Gondwana` (a small namesake with exactly that name). It now takes the label Discogs ranks first, e.g. `Smallville Records`, which lists Hidden Spheres – Dreaming.
- Large labels (Nonesuch has 8,000+ Discogs entries) no longer miss current releases: the label list is read newest year first and stops at older years, one request instead of ten.
- Discogs release lookups that fail are retried once and shown as a source problem instead of silently missing.

### 2026-12-04 (Deezer label search outage)

- Deezer's label search currently returns nothing for any label, so Deezer releases silently went missing from the feed (e.g. Hidden Spheres – Dreaming on Smallville). This is now shown as a Deezer source problem per label instead of an empty result. Once Deezer's label search works again, the next refresh finds them (empty searches are only cached for 10 minutes now instead of 1 hour).

### 2026-11-23 (Release v0.5.1)

- Release `v0.5.1` (package version `0.5.1`) containing the Deezer lookup-failure fix below.

### 2026-11-23 (Deezer lookup failures)

- A Deezer album lookup that fails (rate limit, timeout) no longer makes a release silently disappear: it is retried once, and if it keeps failing the label is listed under the source problems of the refresh (or the special search), while everything else found is still shown.

### 2026-11-23 (Release v0.5.0)

- Release `v0.5.0` (package version `0.5.0`) containing the special search and the Deezer short-name label search below.

### 2026-11-23

- New `Special search` panel for one-off searches outside the daily feed: own label field, range (last 1–365 days or a whole year) and sources. It changes neither the feed, the label list nor the daily settings; its form is remembered per browser. `Add label to feed` adds the searched label to the list.
- The old `Search directly` button is gone. It took the first MusicBrainz hit (`Smallville` → `Smallville Records`) and then missed releases Deezer lists under the short name.
- Deezer also searches the label name without generic suffixes (`Records`, `Music`, `Ltd.` …). Fixes the missed release Billus – Tumbling Cycles (Deezer label `Smallville`, 2026-11-20) for the feed label `Smallville Records`, in the daily refresh and in one-off searches.
- The left column is no longer sticky on desktop (special search and feed controls together are taller than the screen).

### 2026-11-17 (Release v0.4.0)

- Release `v0.4.0` (package version `0.4.0`) containing the daily feed below.

### 2026-11-17

- An empty label list no longer uses up the day's scheduled refresh: if you add labels after `SCHEDULE_TIME`, the refresh still runs that day.

### 2026-11-13 (Daily feed)

- The app now refreshes your label list every day in the background (`SCHEDULE_TIME`, default 06:00 Europe/Berlin) and shows the latest results immediately when you open it; `Refresh now` runs it on demand.
- Each refresh only checks the last N days (default 7) and adds its finds to the feed, which keeps releases for 90 days. The year mode is gone; a year setting saved in the browser falls back to 7 days.
- Label list and settings are stored on the server (`STATE_FILE_PATH`, Docker volume `/app/data`); existing labels from the browser are moved there automatically on first load.
- `New` badges for releases found since your last visit.
- Label import can add to (`Add from file`) or replace (`Replace from file`) the list; replacing and clearing ask for confirmation.
- Imported names are only linked to a MusicBrainz label on an exact name match; otherwise they are kept by name.
- `Search directly` stays available as a one-off search next to the feed.
- Less CPU while a refresh runs: the page polls a small status endpoint instead of reloading all results every 2 s, and release cards load ~500–600 px covers instead of 1000–1200 px.
- Discogs token moved from the UI to the server env `DISCOGS_TOKEN`.
- Label names with special characters (e.g. `o*rs`) no longer break the MusicBrainz lookup.

### 2026-11-13 (Release v0.3.0)

- Release `v0.3.0` (package version `0.3.0`; `0.2.0` was already used by an earlier tag) containing the v2 search rework and source chips below.

### 2026-11-13

- Reworked search for reliability and speed: Deezer + MusicBrainz are the default sources and run in parallel per label; Discogs is optional and uses exact label ids instead of fuzzy label search.
- Source dropdown replaced by source toggle chips (`sources` in the API; `sourceMode` still accepted).
- New streamed endpoint `POST /api/releases/stream`; the UI sends one request, renders label by label and can cancel.
- Per-provider rate limiters with `Retry-After` handling, single retry layer, persistent provider cache (`CACHE_FILE_PATH`, Docker volume `/app/data`).
- Labels without a MusicBrainz match are kept by name instead of being dropped on import.
- Better dedupe across sources (featured artists, ` - EP` suffix, small date drift) and iTunes matching for multi-artist credits.
- Fixed: MusicBrainz year-only dates leaking into day searches, Discogs token in URLs/logs, date window depending on server timezone.
- Default User-Agents for MusicBrainz and Discogs (code and `docker-compose.yml`) are now the neutral placeholder `example-app/0.0.0` without any traceable contact data.

### 2026-03-20

- Added new primary source mode `discogs` in API and UI (`Discogs only`).
- Implemented Discogs label search flow with exact date filtering from release detail field `released`.
- Added Discogs enrichment fields for primary mode: `styles`, `trackCount`, and deterministic type inference (`Album`/`EP`/`Single`).
- Release cards now render `Styles` when available, alongside `Genres`.
- Added tests for Discogs primary search behavior (including `Smallville` 2026 and exact-day matching) and Discogs track counting rules.
- Added Apple link enrichment in `discogs` mode via iTunes matching (artist/album links in cards when matched).
- Added Discogs request throttling + retry behavior for `429` and a clearer user-facing partial-failure message for Discogs rate limits.
- Added optional Discogs token input in the UI; request token now overrides env token for that search.
- Multi-label searches now render release cards incrementally and show a spinner hint while more results are still loading.
- Switched default source mode to `discogs` and removed user-selectable `itunes only` mode; iTunes remains active for Apple link enrichment.

### 2026-03-19

- Added GitHub Actions workflow `.github/workflows/dockerhub-push.yml` for Docker Hub push-only CI.
- Workflow now builds and pushes `drmsbh/labelsearch` image tags (`latest` on `main`, `<git-tag>` on tag push).
- Documented required GitHub Secrets for Docker Hub authentication.
- Switched Docker build/runtime base images to `node:22-alpine` and `npm ci` for a leaner, reproducible container build.
- Updated Docker tag strategy: `main` pushes publish `latest`; git tag pushes publish the same tag name.
- Added workflow-level `IMAGE_NAME` variable to control Docker Hub repository name centrally.

### 2026-03-13

- Added server-side file logging (default `logs/app.log`) for startup, HTTP requests, and provider/search errors.
- Added `LOG_FILE_PATH` environment variable and docker-compose default (`/app/logs/app.log`).
- Aligned per-card action row to the bottom so Apple icons / copy fallback button sit on the same visual baseline across cards.
- Added card-level fallback action: if no Apple links exist, show a button to copy `Artist + Album` to clipboard.
- Increased Apple icon button size for better tap/click usability.
- Mobile controls panel is no longer sticky; search/filter section now scrolls with the page.
- Switched Apple app icon buttons to use the provided Wikimedia Apple Music icon asset URL.
- Updated Apple app links to use a unified Apple Music-style icon for both artist and album actions.
- Replaced Apple link text in release cards with compact icon buttons (artist/album) while keeping app deep links.
- Removed explicit Apple web fallback links from cards; only direct app links are shown.
- Apple Music links now provide direct desktop-app deep links (`music://...`) with explicit web fallback links.
- Restored Apple Music links in release cards while keeping reduced core metadata layout.
- Reduced release card UI to core fields only: album title, artist, release date, label, genre.
- Normalized MusicBrainz/CAA cover usage to explicit `front-1200` URL to avoid very large original cover files.
- Added multi-source enrichment fallback (iTunes -> Deezer -> Discogs) for links/covers/genre.
- Added deep MusicBrainz metadata mapping: status, country, barcode, packaging, media format, and track count.
- Added external links rendering on release cards (Apple, Deezer, Discogs, official links from MusicBrainz relations).
- Added optional Discogs env vars (`DISCOGS_TOKEN`, `DISCOGS_USER_AGENT`).
- Added export for the current label list (`Export List`) with re-upload compatible format.
- Upgraded cover handling to high-res Apple artwork URLs (`1200x1200bb.jpg`).
- Fixed form control overflow so dropdowns stay within their grid container.
- Import now supports comments (`#...`) and ignores leading/trailing whitespace in label rows.
- Export writes the same structure with a comment header line and plain text label rows.
- Import/export format is a plain text list (quotes optional, not required).
- Added an in-app instruction panel with usage steps and import file example.
- Improved cover quality/accuracy by preferring Cover Art Archive original images with iTunes fallback.
- Set iTunes fallback artwork target size to `1200x1200bb.jpg`.
- Added runtime cover URL normalization in the card renderer to avoid stale `100x100` display links.
- Refined control layout: instructions moved to collapsible details and button groups optimized for clearer action priority.
- Updated direct-search UX: selected label from lookup is now used explicitly via `Search with selected label`; otherwise first result is used.
- Added range selector with `Days` / `Year` mode (`7 Days` default).
- Fixed range selector layout overlap by switching to a stable flex-based control layout.
- Improved mid-size responsive controls: filter row switches to a two-column layout with full-width source selector.
- Adjusted mid-size control grid to explicit 2x2 placement: `[empty][Range]` then `[Country][Source]`.
- Fixed remaining range/filter overlap by making the control grid two-column by default (mobile stays one-column).
