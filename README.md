# MusicOrbit

A self-hosted, open-source music library, browser player, metadata manager, and optional Soulseek acquisition hub — designed to give you a clean single-screen workflow for discovering, tagging, organizing, and playing your own music collection.

**[Documentation & Guides → musicorbit.app](https://musicorbit.app)**

## Features

- **Incremental Library Scanner:** Indexes `.flac`, `.mp3`, `.m4a`, `.aac`, `.ogg`, `.opus`, and `.wav` files into SQLite (WAL mode) with SHA-256 deduplicated cover art caching.
- **Built-in Browser Player & Installable PWA:** HTTP `206 Partial Content` byte-range audio streaming, automatic **ALAC → lossless FLAC** transcoding, persistent desktop & mobile mini-player, slide-over queue, synced sing-along `.lrc` lyrics (LRCLIB), mobile swipe-back routing, OS Media Session controls, and standalone PWA support on iOS, Android, and desktop.
- **Rich Metadata Management:**
  - Full on-demand track metadata editor writing real tags back to disk via `node-taglib-sharp` (title, artist, album artist, album, track/disc numbers, year, genre, composer, BPM, comment, lyrics, and embedded cover art).
  - Multi-provider **Fetch Metadata** lookup (**Deezer**, **MusicBrainz**, and **LRCLIB** for lyrics) with a per-field **Current → Suggested** diff so you can accept all fields, fill empty fields only, or cherry-pick individual tags and cover art.
  - Album-wide **Fix Tags** modal with MusicBrainz release matching, plus an artist portrait picker & custom uploader.
- **Home Stats Dashboard & Shareable Recaps:** Per-user listening stats (listening time, streaks, 90-day activity heatmap, lossless codec breakdown, Web vs. OpenSubsonic app split, and auto-detecting **listening history import** for Spotify, Apple Music, Last.fm, and ListenBrainz) plus Monthly & Yearly Recaps (unlocking December 1 and updating live through December 31) with locally generated social PNG share cards and one-click Top 25 playlists.
- **Built-in OpenSubsonic API & Mobile App Support:** Native Subsonic / OpenSubsonic 1.16.1 REST API (`/rest/*.view`) with per-user rotatable App Passwords, full Symfonium / Amperfy / Arpeggi / Feishin support (CarPlay, Android Auto, offline downloads, scrobbling, and synced `getLyricsBySongId` lyrics), plus strict per-user library isolation.
- **Playlists & Spotify / `.csv` / `.m3u8` Interoperability:** Create, reorder, customize covers, and play playlists in the browser, import Spotify Account Data (`Playlist1.json` multi-playlist exports and `YourLibrary.json` Liked Songs) or Exportify `.csv` files with missing-track backfill, and automatically mirror standard `#EXTM3U` (`.m3u8`) playlists on disk for Navidrome and Symfonium.
- **Post-Processing Pipeline & Review Queue:** Watches `DOWNLOADS_DIR`, matches incoming albums and single tracks, writes clean tags & cover art, handles duplicates, organizes files into `MUSIC_DIR/Artist/Album (Year)/...`, and routes uncertain matches into an interactive **Review Queue**.
- **Optional External Transfer Integration (`slskd`):** Connect an optional self-hosted `slskd` instance via its REST API to search, queue, and track external peer-to-peer transfers. MusicOrbit is designed to work completely standalone as a local music library and player without `slskd`.
- **Multi-User Auth & Isolated Libraries:** Enabled by default (`AUTH_ENABLED=true`) with first-run admin setup, per-user isolated music folders, per-user Soulseek permissions (off by default), salted `scrypt` password hashing, `HttpOnly` session cookies, brute-force rate limiting, and host CLI password recovery.
- **Single-Container Multi-Arch Docker Release:** Pre-built `linux/amd64` + `linux/arm64` image (`ghcr.io/musicorbit/musicorbit`) serving the Fastify API, React PWA, and bundled `ffmpeg` on port `4410`.

## Quick Start with Docker

No need to clone the repository — create a `docker-compose.yml` file with the pre-built multi-arch image (`linux/amd64` + `linux/arm64`):

```yaml
services:
  musicorbit:
    image: ghcr.io/musicorbit/musicorbit:latest
    container_name: musicorbit
    restart: unless-stopped
    ports:
      - "4410:4410"
    environment:
      MUSIC_DIR: /music
      DATA_DIR: /data
      DOWNLOADS_DIR: /downloads
      AUTH_ENABLED: "true"
    volumes:
      - ./music:/music
      - ./data:/data
      - ./downloads:/downloads
```

Then start MusicOrbit:

```bash
docker compose up -d
```

Open **http://localhost:4410** in your browser. On first launch (with `AUTH_ENABLED=true`), MusicOrbit will prompt you to create your local admin account.

To update to the latest release later:

```bash
docker compose pull && docker compose up -d
```

To run the optional bundled `slskd` daemon alongside MusicOrbit (using the full [`docker-compose.yml`](docker-compose.yml) in this repo):

```bash
docker compose --profile soulseek up -d
```

## Local Development

### Prerequisites

- Node.js 22+ and npm

### Setup

```bash
# 1. Install dependencies across all workspaces
npm install

# 2. Copy the example environment file
cp .env.example .env

# 3. Start the Fastify API (port 4410) and Vite Web UI (port 5173)
npm run dev
```

Open **http://localhost:5173** in your browser.

### Scripts

| Command | Description |
| --- | --- |
| `npm run dev` | Run API (`:4410`) and Web UI (`:5173`) together in watch mode |
| `npm run dev:api` | Run only the Fastify backend |
| `npm run dev:web` | Run only the Vite frontend |
| `npm run typecheck` | Type-check `@musicorbit/shared`, `@musicorbit/api`, and `@musicorbit/web` |
| `npm test` | Run the API automated test suite |
| `npm run build` | Build production bundles for all workspaces |
| `npm run dev:docs` | Run the Astro + Starlight docs site (`docs/`) locally on `:4321` |
| `npm run build:docs` | Build the static documentation site into `docs/dist/` |
| `npm run reset-password -- <username>` | Interactively reset any user or admin password on the host (hidden prompt, revokes active sessions) |

### Resetting a Lost Admin Password

Regular users can have their passwords reset by any Admin in the **Users** screen. If you lose access to the Admin account, run the host-only recovery CLI from your server or Docker container:

```bash
# Local / bare-metal install
npm run reset-password -- admin

# Docker container
docker exec -it musicorbit npm run reset-password -- admin
```

Passwords are never accepted as command-line arguments (so they cannot leak into shell history); the CLI prompts with hidden input, hashes with `scrypt`, and immediately revokes all existing sessions for that account.

## Configuration (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `4410` | HTTP port for the API (and web UI in production/Docker mode) |
| `HOST` | `0.0.0.0` | Network interface to bind |
| `MUSIC_DIR` | `./sample-music` | Directory containing your audio library (`/music` in Docker) |
| `DATA_DIR` | `./data` | Directory for `musicorbit.db`, cover cache, and artist images (`/data` in Docker) |
| `DOWNLOADS_DIR` | `./downloads` | Incoming folder scanned by the import pipeline (`/downloads` in Docker) |
| `AUTO_IMPORT_THRESHOLD` | `85` | Minimum MusicBrainz match score (`0–100`) for automatic import |
| `FETCH_ARTIST_IMAGES` | `true` | Set to `false` to disable external artist portrait lookups (offline mode) |
| `AUTH_ENABLED` | `true` | Enabled by default (first-run admin setup & login). Set to `false` only for local single-user dev |
| `SLSKD_URL` | *(empty)* | Optional fallback URL of your `slskd` instance (recommended: configure right in the UI under **System & Scanner**) |
| `SLSKD_API_KEY` | *(empty)* | Optional fallback `slskd` API key (recommended: configure right in the UI under **System & Scanner**) |
| `WEB_DIST_DIR` | *(empty)* | Path to built Vite `dist/` directory for single-port production serving |

## Project Structure

```text
musicorbit/
├── packages/shared/   # Shared TypeScript types & API contracts
├── apps/api/          # Fastify v5 REST API, SQLite/Drizzle DB, scanner, tag writer, importer
├── apps/web/          # React 19 + Vite + Tailwind CSS v4 single-page app
├── docs/              # Astro + Starlight landing page & documentation (musicorbit.app)
├── Dockerfile         # Multi-stage production container
└── docker-compose.yml # MusicOrbit + optional slskd profile
```

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development workflow and PR guidelines.

## Legal Disclaimer

MusicOrbit is an open-source, self-hosted music library manager and audio player. It does **not** host, index, provide, or distribute any audio files or copyrighted material. Optional third-party integrations (such as `slskd`) are disabled by default and connect solely to user-configured external services. Users are solely responsible for ensuring they have the legal right to download, store, tag, and stream any media managed with this software in accordance with applicable laws in their jurisdiction.

## License

MusicOrbit is free software licensed under the [GNU Affero General Public License v3.0](LICENSE).
