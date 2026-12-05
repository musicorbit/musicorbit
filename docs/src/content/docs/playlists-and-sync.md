---
title: Playlists, Spotify & .m3u8 Sync
description: Create playlists with custom covers, import Spotify Account Data JSON (Playlist1.json & YourLibrary.json) or Exportify CSVs, and auto-sync .m3u8 files on disk.
---

MusicOrbit treats playlists as first-class portable files — never locked inside a proprietary database.

## Managing playlists

- Create, rename, reorder tracks (drag or move), and play playlists directly in the browser.
- **Custom Playlist Covers:** Upload your own cover image for any playlist or reset back to the dynamic album-art mosaic.
- **Per-user isolation:** Every user's playlists belong strictly to their own account and library.

## Automatic `.m3u8` mirroring on disk

Enable **Playlist `.m3u8` Sync** under **System & Scanner → Sync & Lyrics** *(Members: **Library Settings → Sync & Lyrics**)*. Whenever you create, update, reorder, rename, or delete a playlist in MusicOrbit, it automatically writes a standard UTF-8 `#EXTM3U` (`.m3u8`) file with **relative track paths** inside your playlists folder.

Because paths are relative, external servers and mobile apps like [Navidrome & Symfonium](/navidrome-symfonium/) pick up your playlists automatically without manual exports.

## Importing playlists (Spotify `.json`, `.csv`, and `.m3u8`)

Click **Import Playlist** on the Playlists screen and drop or select any of the following formats (auto-detected):

1. **Spotify Account Data `Playlist1.json` (and `Playlist2.json`, etc.):**
   - Upload directly from your official Spotify privacy export — no third-party tool required.
   - MusicOrbit previews every playlist inside the file so you can import all of them at once or pick specific playlists.
   - Supports standard Spotify tracks and `localTrack` entries, while automatically skipping non-music items like podcast episodes.
2. **Spotify Account Data `YourLibrary.json` (Liked Songs):**
   - Imports your saved/liked tracks straight into a **Liked Songs** playlist (with an editable playlist name).
3. **Spotify / Exportify & Soundiiz `.csv` files:**
   - Matches every song against your local library and preserves any unmatched songs in **Missing Tracks**.
4. **Standard `.m3u` / `.m3u8` files:**
   - Matches tracks by relative file path, filename, or normalized `#EXTINF` artist & title metadata.

### Spotify Account Data quick reference

| Spotify Export File | Where to Import in MusicOrbit |
| :--- | :--- |
| `Playlist1.json` *(or `Playlist2.json`, …)* | **Playlists → Import Playlist** (imports all or selected playlists) |
| `YourLibrary.json` | **Playlists → Import Playlist** (imports saved tracks as **Liked Songs**) |
| `StreamingHistory_music_*.json` / `Streaming_History_Audio_*.json` | **Recaps → Import History** (populates Home Stats & Monthly/Yearly Recaps) |

### Missing track tracking & auto-backfill

- Unmatched songs from any import appear in a dedicated **Missing Tracks** list on the playlist page.
- If you later upload, import, rescan, or download one of those missing songs, MusicOrbit **automatically backfills** it into the playlist and removes it from the missing list.
- If `slskd` is configured and enabled for your account, you can trigger a batch Soulseek search for missing playlist tracks in one click.
