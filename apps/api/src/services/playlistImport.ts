import path from "node:path";
import type Database from "better-sqlite3";
import type { PlaylistImportFormat } from "@musicorbit/shared";
import type { PlaylistBatchSearchService } from "./playlistBatchSearch.js";

export interface ParsedPlaylistEntry {
  title: string;
  artist: string;
  album: string | null;
  rawPath?: string;
  rawLabel: string;
}

export interface ParsedSpotifyPlaylist {
  name: string;
  description: string | null;
  entries: ParsedPlaylistEntry[];
  skippedNonMusicCount: number;
}

export interface LocalLibraryTrack {
  id: number;
  title: string;
  artistName: string;
  filePath: string;
}

/**
 * Strips invisible Unicode directional/format characters (e.g. U+200E LRM present in
 * some Spotify export titles) and collapses surrounding whitespace.
 */
export function cleanImportText(input: unknown): string {
  if (typeof input !== "string") return "";
  return input
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strips accents, featured-artist / remaster parentheticals, and punctuation
 * so Spotify/Exportify titles reliably match local tags.
 */
export function normalizeForMatching(input: string): string {
  return cleanImportText(input)
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s*[\(\[](feat\.?|ft\.?|featuring|with\b|remaster(?:ed)?[^)\]]*|deluxe[^)\]]*|radio edit|album version|explicit|clean)[^)\]]*[\)\]]/gi, " ")
    .replace(/\s+-\s+(remaster(?:ed)?.*|radio edit|single version|album version)$/i, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Splits multi-artist fields (e.g. Exportify's "Adele;Someone Else" or "Artist A, Artist B")
 * and returns the primary artist first followed by individual artist tokens.
 */
export function extractArtistVariants(artist: string): string[] {
  const full = normalizeForMatching(artist);
  if (!full) return [];
  const parts = artist
    .split(/[;,/]|\s+(?:feat\.?|ft\.?|featuring|with|x)\s+/i)
    .map((p) => normalizeForMatching(p))
    .filter(Boolean);
  return Array.from(new Set([full, ...parts]));
}

/**
 * RFC-4180 compliant CSV parser supporting quoted commas, escaped double quotes (""),
 * UTF-8 BOM, and both CRLF and LF newlines.
 */
export function parseCsvRows(content: string): string[][] {
  const cleaned = content.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];

    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && cleaned[i + 1] === "\n") {
        i += 1;
      }
      row.push(field.trim());
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }

  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) {
    rows.push(row);
  }

  return rows;
}

function findColumnIndex(headers: string[], candidates: string[]): number {
  const normalized = headers.map((h) => h.toLowerCase().trim());
  for (const cand of candidates) {
    const idx = normalized.indexOf(cand);
    if (idx !== -1) return idx;
  }
  // Substring fallback (e.g. "spotify track name")
  for (const cand of candidates) {
    const idx = normalized.findIndex((h) => h.includes(cand));
    if (idx !== -1) return idx;
  }
  return -1;
}

/**
 * Parses Exportify, Soundiiz, TuneMyMusic, or generic CSV playlists into structured track entries.
 */
export function parseCsvPlaylist(content: string): ParsedPlaylistEntry[] {
  const rows = parseCsvRows(content);
  if (rows.length < 2) return [];

  const headerRow = rows[0] ?? [];
  const titleIdx = findColumnIndex(headerRow, [
    "track name",
    "title",
    "track",
    "song",
    "song name",
    "name",
  ]);
  const artistIdx = findColumnIndex(headerRow, [
    "artist name(s)",
    "artist names",
    "artist name",
    "artist",
    "artists",
    "album artist name(s)",
  ]);
  const albumIdx = findColumnIndex(headerRow, ["album name", "album"]);

  if (titleIdx === -1) {
    return [];
  }

  const entries: ParsedPlaylistEntry[] = [];
  for (let i = 1; i < rows.length; i += 1) {
    const cols = rows[i] ?? [];
    const title = (cols[titleIdx] ?? "").trim();
    const rawArtist = artistIdx >= 0 ? (cols[artistIdx] ?? "").trim() : "";
    const album = albumIdx >= 0 ? (cols[albumIdx] ?? "").trim() || null : null;

    if (!title) continue;

    // Exportify joins multiple artists with ";" -> display cleanly with ", "
    const artist = rawArtist
      ? rawArtist
          .split(";")
          .map((s) => s.trim())
          .filter(Boolean)
          .join(", ")
      : "Unknown Artist";

    entries.push({
      title,
      artist,
      album,
      rawLabel: rawArtist ? `${artist} - ${title}` : title,
    });
  }

  return entries;
}

function splitArtistTitleLabel(label: string): { artist: string; title: string } {
  const parts = label.split(/\s+[-–—]\s+/);
  if (parts.length >= 2 && parts[0] && parts[1]) {
    return {
      artist: parts[0].trim(),
      title: parts.slice(1).join(" - ").trim(),
    };
  }
  return { artist: "Unknown Artist", title: label.trim() };
}

/**
 * Parses standard #EXTM3U / .m3u8 files into structured entries while preserving
 * both relative paths and #EXTINF artist/title labels.
 */
export function parseM3u8Playlist(content: string): ParsedPlaylistEntry[] {
  const rawLines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
  const entries: ParsedPlaylistEntry[] = [];
  let pendingExtinf: string | null = null;

  for (const rawLine of rawLines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      const commaIdx = line.indexOf(",");
      pendingExtinf = commaIdx >= 0 ? line.slice(commaIdx + 1).trim() : null;
      continue;
    }
    if (line.startsWith("#")) continue;

    const normalizedPath = line.replace(/\\/g, "/").replace(/^\.\//, "");
    const baseNoExt = path.posix
      .basename(normalizedPath)
      .replace(/\.[^.]+$/, "")
      .replace(/^\d{1,3}[\s._-]+/, "")
      .trim();

    const parsed = pendingExtinf
      ? splitArtistTitleLabel(pendingExtinf)
      : splitArtistTitleLabel(baseNoExt || normalizedPath);

    entries.push({
      title: parsed.title || baseNoExt || normalizedPath,
      artist: parsed.artist || "Unknown Artist",
      album: null,
      rawPath: normalizedPath,
      rawLabel: pendingExtinf || line,
    });
    pendingExtinf = null;
  }

  return entries;
}

function decodeSpotifyLocalSegment(raw: string | undefined): string {
  if (!raw) return "";
  try {
    return cleanImportText(decodeURIComponent(raw.replace(/\+/g, " ")));
  } catch {
    return cleanImportText(raw.replace(/\+/g, " "));
  }
}

function parseSpotifyLocalTrack(localTrack: Record<string, unknown>): ParsedPlaylistEntry | null {
  const directTitle = cleanImportText(localTrack.trackName ?? localTrack.track ?? localTrack.name);
  const directArtist = cleanImportText(localTrack.artistName ?? localTrack.artist);
  const directAlbum = cleanImportText(localTrack.albumName ?? localTrack.album) || null;
  if (directTitle) {
    const artist = directArtist || "Unknown Artist";
    return {
      title: directTitle,
      artist,
      album: directAlbum,
      rawLabel: directArtist ? `${artist} - ${directTitle}` : directTitle,
    };
  }

  const uri = typeof localTrack.uri === "string" ? localTrack.uri.trim() : "";
  if (uri.startsWith("spotify:local:")) {
    // Format: spotify:local:<artist>:<album>:<track>:<duration>
    const parts = uri.split(":");
    const artist = decodeSpotifyLocalSegment(parts[2]) || "Unknown Artist";
    const album = decodeSpotifyLocalSegment(parts[3]) || null;
    const title = decodeSpotifyLocalSegment(parts[4]);
    if (title) {
      return {
        title,
        artist,
        album,
        rawLabel: artist !== "Unknown Artist" ? `${artist} - ${title}` : title,
      };
    }
  }
  return null;
}

export function isSpotifyHistoryJson(parsed: unknown): boolean {
  if (!Array.isArray(parsed) || parsed.length === 0) return false;
  const first = parsed[0];
  if (!first || typeof first !== "object") return false;
  const obj = first as Record<string, unknown>;
  return (
    ("endTime" in obj && "msPlayed" in obj) ||
    ("ts" in obj && ("ms_played" in obj || "master_metadata_track_name" in obj))
  );
}

/**
 * Auto-detects playlist file format across .m3u8, .csv, Spotify Playlist1.json,
 * and Spotify YourLibrary.json.
 */
export function detectPlaylistImportFormat(
  content: string,
  explicit?: PlaylistImportFormat,
): PlaylistImportFormat {
  if (explicit) return explicit;
  const cleaned = content.replace(/^\uFEFF/, "").trimStart();

  if (cleaned.startsWith("{") || cleaned.startsWith("[")) {
    try {
      const parsed = JSON.parse(cleaned) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (Array.isArray(obj.playlists)) {
          return "spotify_playlists";
        }
        if (Array.isArray(obj.tracks)) {
          return "spotify_library";
        }
      }
      // Fall through as spotify_playlists so the JSON parser can return a tailored JSON error
      return "spotify_playlists";
    } catch {
      // Not valid JSON; continue checking M3U8/CSV
    }
  }

  const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? "";
  if (firstLine.startsWith("#EXTM3U") || firstLine.startsWith("#EXTINF")) {
    return "m3u8";
  }
  const lower = firstLine.toLowerCase();
  if (
    lower.includes(",") &&
    (lower.includes("track") || lower.includes("artist") || lower.includes("title"))
  ) {
    return "csv";
  }
  return "m3u8";
}

/**
 * Parses Spotify Account Data `Playlist1.json` (and `Playlist2.json`, etc.):
 * `{ "playlists": [ { "name": "...", "description": ..., "items": [ { "track": { ... } } ] } ] }`
 */
export function parseSpotifyPlaylistsJson(content: string): {
  playlists: ParsedSpotifyPlaylist[];
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    return { playlists: [], error: "Invalid JSON file. Please upload an unmodified Spotify export file." };
  }

  if (isSpotifyHistoryJson(parsed)) {
    return {
      playlists: [],
      error:
        "That looks like a Spotify listening history file — upload it under Recaps → Import History instead.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      playlists: [],
      error:
        "Unrecognized JSON format. For Spotify playlists, upload Playlist1.json (your playlists) or YourLibrary.json (your Liked Songs).",
    };
  }

  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.playlists)) {
    if (Array.isArray(root.tracks)) {
      const lib = parseSpotifyLibraryJson(content);
      if (lib.error) return { playlists: [], error: lib.error };
      return {
        playlists: [
          {
            name: "Liked Songs",
            description: "Imported from Spotify Library",
            entries: lib.entries,
            skippedNonMusicCount: 0,
          },
        ],
      };
    }
    return {
      playlists: [],
      error:
        "Unrecognized Spotify JSON file. Supported playlist files are Playlist1.json (your playlists) and YourLibrary.json (your Liked Songs).",
    };
  }

  const playlists: ParsedSpotifyPlaylist[] = [];
  root.playlists.forEach((rawPl, idx) => {
    if (!rawPl || typeof rawPl !== "object") return;
    const pl = rawPl as Record<string, unknown>;
    const rawName = cleanImportText(pl.name);
    const name = (rawName || `Spotify Playlist ${idx + 1}`).slice(0, 120);
    const description = cleanImportText(pl.description) || null;
    const rawItems = Array.isArray(pl.items) ? pl.items : [];

    const entries: ParsedPlaylistEntry[] = [];
    let skippedNonMusicCount = 0;

    for (const rawItem of rawItems) {
      if (!rawItem || typeof rawItem !== "object") {
        skippedNonMusicCount += 1;
        continue;
      }
      const item = rawItem as Record<string, unknown>;
      const trackObj =
        item.track && typeof item.track === "object"
          ? (item.track as Record<string, unknown>)
          : null;

      if (trackObj) {
        const title = cleanImportText(trackObj.trackName ?? trackObj.name ?? trackObj.track);
        const rawArtist = cleanImportText(trackObj.artistName ?? trackObj.artist);
        const album = cleanImportText(trackObj.albumName ?? trackObj.album) || null;
        if (title) {
          const artist = rawArtist || "Unknown Artist";
          entries.push({
            title,
            artist,
            album,
            rawLabel: rawArtist ? `${artist} - ${title}` : title,
          });
          continue;
        }
      }

      const localObj =
        item.localTrack && typeof item.localTrack === "object"
          ? (item.localTrack as Record<string, unknown>)
          : null;
      if (localObj) {
        const parsedLocal = parseSpotifyLocalTrack(localObj);
        if (parsedLocal) {
          entries.push(parsedLocal);
          continue;
        }
      }

      // Episodes, audiobooks, or deleted/null track items
      skippedNonMusicCount += 1;
    }

    playlists.push({
      name,
      description,
      entries,
      skippedNonMusicCount,
    });
  });

  if (playlists.length === 0) {
    return { playlists: [], error: "That Spotify playlist file did not contain any playlists." };
  }

  return { playlists };
}

/**
 * Parses Spotify Account Data `YourLibrary.json`:
 * `{ "tracks": [ { "artist": "...", "album": "...", "track": "...", "uri": "..." } ] }`
 */
export function parseSpotifyLibraryJson(content: string): {
  entries: ParsedPlaylistEntry[];
  error?: string;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.replace(/^\uFEFF/, ""));
  } catch {
    return { entries: [], error: "Invalid JSON file. Please upload an unmodified YourLibrary.json file." };
  }

  if (isSpotifyHistoryJson(parsed)) {
    return {
      entries: [],
      error:
        "That looks like a Spotify listening history file — upload it under Recaps → Import History instead.",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      entries: [],
      error:
        "Unrecognized JSON format. Upload YourLibrary.json (your Liked Songs) or Playlist1.json (your playlists).",
    };
  }

  const root = parsed as Record<string, unknown>;
  if (!Array.isArray(root.tracks)) {
    return {
      entries: [],
      error: "Could not find a saved tracks list in that YourLibrary.json file.",
    };
  }

  const entries: ParsedPlaylistEntry[] = [];
  for (const rawTrack of root.tracks) {
    if (!rawTrack || typeof rawTrack !== "object") continue;
    const t = rawTrack as Record<string, unknown>;
    const title = cleanImportText(t.track ?? t.trackName ?? t.name);
    const rawArtist = cleanImportText(t.artist ?? t.artistName);
    const album = cleanImportText(t.album ?? t.albumName) || null;
    if (!title) continue;
    const artist = rawArtist || "Unknown Artist";
    entries.push({
      title,
      artist,
      album,
      rawLabel: rawArtist ? `${artist} - ${title}` : title,
    });
  }

  if (entries.length === 0) {
    return { entries: [], error: "YourLibrary.json does not contain any saved tracks to import." };
  }

  return { entries };
}

export interface LibraryTrackMatcher {
  match: (entry: ParsedPlaylistEntry) => number | null;
}

/**
 * Builds fast lookup indexes over local SQLite tracks to match imported entries
 * by relative path, filename, or normalized title + artist.
 */
export function buildLibraryTrackMatcher(
  allTracks: LocalLibraryTrack[],
  musicDir: string,
): LibraryTrackMatcher {
  const byRelPath = new Map<string, number>();
  const byBasename = new Map<string, number>();
  const byTitle = new Map<string, Array<{ id: number; artistNorm: string; artistVariants: string[] }>>();

  for (const t of allTracks) {
    const rel = path.relative(musicDir, t.filePath).split(path.sep).join("/").toLowerCase();
    byRelPath.set(rel, t.id);
    byBasename.set(path.basename(t.filePath).toLowerCase(), t.id);

    const normTitle = normalizeForMatching(t.title);
    if (!normTitle) continue;
    const list = byTitle.get(normTitle) ?? [];
    list.push({
      id: t.id,
      artistNorm: normalizeForMatching(t.artistName),
      artistVariants: extractArtistVariants(t.artistName),
    });
    byTitle.set(normTitle, list);
  }

  return {
    match(entry: ParsedPlaylistEntry): number | null {
      // 1. Direct path / filename match (for .m3u8 files)
      if (entry.rawPath) {
        const lowerPath = entry.rawPath.toLowerCase();
        const byPath = byRelPath.get(lowerPath);
        if (byPath !== undefined) return byPath;

        const base = path.posix.basename(lowerPath);
        const byBase = byBasename.get(base);
        if (byBase !== undefined) return byBase;
      }

      // 2. Normalized title + artist match (works across Exportify CSV & #EXTINF)
      const normTitle = normalizeForMatching(entry.title);
      if (!normTitle) return null;

      const candidates = byTitle.get(normTitle);
      if (!candidates || candidates.length === 0) return null;

      const entryArtists = extractArtistVariants(entry.artist);
      if (entryArtists.length === 0 || entry.artist === "Unknown Artist") {
        // Only auto-match on title alone if there is a single unambiguous local track
        return candidates.length === 1 ? (candidates[0]?.id ?? null) : null;
      }

      // Exact artist variant match
      for (const cand of candidates) {
        if (cand.artistVariants.some((v) => entryArtists.includes(v))) {
          return cand.id;
        }
      }

      // Partial artist containment (e.g. "marina" <-> "marina and the diamonds")
      for (const cand of candidates) {
        for (const ea of entryArtists) {
          if (ea.length < 3) continue;
          if (cand.artistNorm.includes(ea) || ea.includes(cand.artistNorm)) {
            return cand.id;
          }
        }
      }

      return null;
    },
  };
}

/**
 * Re-checks missing tracks across ALL playlists against the current local library.
 * Called automatically after post-processing imports new tracks so downloaded songs
 * seamlessly move from "Missing Tracks" into playable playlist tracks.
 */
export function recheckAllPlaylistsMissingTracks(
  sqlite: Database.Database,
  musicDirOrResolver: string | ((userId: number) => string),
  batchSearchService?: PlaylistBatchSearchService,
  userId?: number,
): number {
  const missingRows = (
    userId !== undefined
      ? sqlite
          .prepare(
            `
            SELECT pmt.id, pmt.playlist_id AS playlistId, p.user_id AS userId, pmt.title, pmt.artist, pmt.album
            FROM playlist_missing_tracks pmt
            JOIN playlists p ON p.id = pmt.playlist_id
            WHERE p.user_id = ?
            ORDER BY pmt.playlist_id ASC, pmt.position ASC, pmt.id ASC
          `,
          )
          .all(userId)
      : sqlite
          .prepare(
            `
            SELECT pmt.id, pmt.playlist_id AS playlistId, p.user_id AS userId, pmt.title, pmt.artist, pmt.album
            FROM playlist_missing_tracks pmt
            JOIN playlists p ON p.id = pmt.playlist_id
            ORDER BY p.user_id ASC, pmt.playlist_id ASC, pmt.position ASC, pmt.id ASC
          `,
          )
          .all()
  ) as Array<{
    id: number;
    playlistId: number;
    userId: number;
    title: string;
    artist: string;
    album: string | null;
  }>;

  if (missingRows.length === 0) return 0;

  const rowsByUser = new Map<number, typeof missingRows>();
  for (const row of missingRows) {
    const list = rowsByUser.get(row.userId) ?? [];
    list.push(row);
    rowsByUser.set(row.userId, list);
  }

  const now = Date.now();
  let totalMatched = 0;

  const userTracksStmt = sqlite.prepare(
    `
    SELECT t.id, t.title, ar.name AS artistName, t.file_path AS filePath
    FROM tracks t
    JOIN artists ar ON ar.id = t.artist_id
    WHERE t.user_id = ?
  `,
  );
  const maxPosStmt = sqlite.prepare(
    "SELECT COALESCE(MAX(position), -1) AS maxPos FROM playlist_tracks WHERE playlist_id = ?",
  );
  const existsInPlaylistStmt = sqlite.prepare(
    "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? LIMIT 1",
  );
  const insertTrackStmt = sqlite.prepare(
    "INSERT INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)",
  );
  const deleteMissingStmt = sqlite.prepare("DELETE FROM playlist_missing_tracks WHERE id = ?");
  const touchPlaylistStmt = sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?");

  const nextPosByPlaylist = new Map<number, number>();
  const touchedPlaylists = new Set<number>();

  const tx = sqlite.transaction(() => {
    for (const [ownerId, ownerMissing] of rowsByUser.entries()) {
      const userTracks = userTracksStmt.all(ownerId) as LocalLibraryTrack[];
      const ownerMusicDir =
        typeof musicDirOrResolver === "function" ? musicDirOrResolver(ownerId) : musicDirOrResolver;
      const matcher = buildLibraryTrackMatcher(userTracks, ownerMusicDir);

      for (const row of ownerMissing) {
        const matchId = matcher.match({
          title: row.title,
          artist: row.artist,
          album: row.album,
          rawLabel: `${row.artist} - ${row.title}`,
        });
        if (matchId === null) continue;

        const alreadyInPlaylist = existsInPlaylistStmt.get(row.playlistId, matchId);
        if (!alreadyInPlaylist) {
          let nextPos = nextPosByPlaylist.get(row.playlistId);
          if (nextPos === undefined) {
            const res = maxPosStmt.get(row.playlistId) as { maxPos: number };
            nextPos = res.maxPos + 1;
          }

          insertTrackStmt.run(row.playlistId, matchId, nextPos, now);
          nextPosByPlaylist.set(row.playlistId, nextPos + 1);
          totalMatched += 1;
        }
        deleteMissingStmt.run(row.id);
        batchSearchService?.removeTrackFromJob(row.playlistId, row.id);
        touchedPlaylists.add(row.playlistId);
      }
    }

    for (const plId of touchedPlaylists) {
      touchPlaylistStmt.run(now, plId);
    }
  });
  tx();

  return totalMatched;
}
