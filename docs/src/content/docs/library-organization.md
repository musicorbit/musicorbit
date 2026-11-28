---
title: Library Organization
description: Keep your folders tidy with customizable naming presets, dry-run previews, and safe .m3u8/.lrc tracking.
---

MusicOrbit includes a non-destructive **Library Organizer** that renames and restructures audio files on disk according to their embedded metadata tags.

## Folder structure presets

In **System & Scanner → Organization & Imports** *(Members: **Library Settings → Organization**)*, choose from built-in naming templates:

| Preset | Example Output Path |
| :--- | :--- |
| **Artist / Album / Track** *(default)* | `Artist/Album (Year)/01 - Title.flac` |
| **Artist / Track** | `Artist/01 - Title.flac` |
| **Flat Library** | `Artist - Title.flac` |
| **Keep Existing Layout** | Leaves current folder structure untouched |

Optional toggles let you include the release year in album folders, include padded track numbers, and choose between multi-disc filename prefixes (`1-01 - Title.flac`) or `Disc 1/` subfolders.

Filename segments are automatically sanitized across macOS, Linux, and Windows filesystems (removing illegal characters and normalizing whitespace).

## Clean artist folder consolidation

To avoid cluttered duplicate artist folders (especially on case-sensitive Linux filesystems):

- **Case-insensitive artist & album merging:** Artists differing only by letter casing (e.g., `Lady GaGa` and `Lady Gaga`) are consolidated automatically during library scans so organizing merges them into one canonical folder.
- **Primary artist fallback:** When a file lacks an explicit `Album Artist` tag, featured artist credits (`feat.`, `ft.`, `featuring`) and multi-value `Artist` tag lists are normalized to the primary artist for folder placement — while preserving full collaboration credits on the track and surfacing them on collaborators' **Appears On** shelves. Real bands and duos (such as `Macklemore & Ryan Lewis` or `Tyler, The Creator`) are kept intact.

## Safe dry-run previews & inline conflict resolution

Before moving a single file, click **Preview & Organize Library**:

- Inspect every planned `Old Path → New Path` rename.
- **Missing tags (skipped):** Tracks missing critical tags (`Artist`, `Album`, or `Title`) are safely skipped instead of landing in broken folders. Click **Edit Tags** to fix metadata right in place, or **Delete** (with confirmation) to remove unwanted files.
- **Conflicts (side-by-side resolution):** Duplicate songs, occupied target paths, and existing disk files are never silently overwritten. Each conflict displays side-by-side paths, album names, and audio quality specs (`codec`, `bitrate`, `sample rate`, `duration`, `file size`) with direct actions:
  - **Keep Existing:** Removes the unorganized duplicate from disk and migrates any playlist entries, play history, and cached lyrics onto the kept track.
  - **Replace Existing:** Replaces the existing file with the higher-quality or preferred copy and moves it into the organized path (with safe rollback and playlist/history migration).
  - **Keep Both:** Moves a second edition of a song into its own album folder when the destination path is free.
  - **Edit Tags:** Opens the metadata editor directly and refreshes the preview on save.
  - **Keep All Existing:** Bulk-resolve multiple conflicts at once with confirmation.

## What happens to lyrics & playlists?

When you apply an organization plan or resolve conflicts, MusicOrbit automatically:

1. **Moves paired `.lrc` sidecar files** right alongside their renamed audio files.
2. **Updates every SQLite track path** inside a transaction so playback history and playlists stay intact.
3. **Re-syncs `.m3u8` playlists on disk** so external players like Navidrome and Symfonium immediately see the updated paths.
4. **Cleans empty leftover directories** (including nested folders containing only `.DS_Store` or `Thumbs.db`), strictly scoped inside your `musicDir`.

## Opt-in Auto-Organize

Enable **Auto-Organize** in **System & Scanner → Organization & Imports** to automatically sort well-tagged loose files dropped directly into your music folder during periodic watcher scans.
