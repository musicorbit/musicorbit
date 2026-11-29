import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import type {
  OrganizeApplyResponse,
  OrganizeConflictAction,
  OrganizePreviewResponse,
  OrganizeResolveConflictRequest,
  OrganizeResolveConflictResponse,
  OrganizeResolveConflictsBatchResponse,
  OrganizeTrackFileMeta,
  OrganizeTrackPlanItem,
} from "@musicorbit/shared";
import type { DbContext } from "../db/index.js";
import type { ActivityLogService } from "./activityLog.js";
import {
  formatTrackRelativePath,
  getMissingOrganizationTagReason,
} from "./libraryLayout.js";
import { getSidecarLrcPath } from "./lyrics.js";
import type { PlaylistSyncService } from "./playlistSync.js";
import type { SettingsService } from "./settings.js";

const OS_JUNK_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
const DEFAULT_STABILITY_WINDOW_MS = 10_000;

export class OrganizeConflictError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "OrganizeConflictError";
    this.statusCode = statusCode;
  }
}

interface IndexedTrackForOrganize {
  id: number;
  title: string;
  albumId: number;
  albumTitle: string;
  albumYear: number | null;
  albumArtistName: string;
  trackArtistName: string;
  trackNumber: number | null;
  discNumber: number | null;
  codec: string | null;
  bitrate: number | null;
  sampleRate: number | null;
  durationSeconds: number | null;
  fileSize: number;
  filePath: string;
}

export interface LibraryOrganizerDeps {
  dbContext: DbContext;
  settingsService: SettingsService;
  playlistSync?: PlaylistSyncService;
  activityLog?: ActivityLogService;
  logger?: FastifyBaseLogger;
}

export interface OrganizeOptions {
  userId?: number;
  trackIds?: number[];
  requireStableFiles?: boolean;
  stabilityWindowMs?: number;
}

function isOsJunkFile(name: string): boolean {
  const lower = name.toLowerCase();
  return OS_JUNK_FILES.has(lower) || lower.startsWith("._");
}

function normalizeSongKeyPart(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function buildSongDuplicateKey(artist: string, title: string): string | null {
  const normArtist = normalizeSongKeyPart(artist);
  const normTitle = normalizeSongKeyPart(title);
  if (!normArtist || !normTitle) return null;
  if (normArtist === "unknown artist" || normTitle === "untitled") return null;
  return `${normArtist}::${normTitle}`;
}

async function isEffectivelyEmptyDir(dir: string, depth = 0): Promise<boolean> {
  if (depth > 8) return false;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (entry.isFile()) {
      if (!isOsJunkFile(entry.name)) return false;
    } else if (entry.isDirectory()) {
      const childEmpty = await isEffectivelyEmptyDir(path.join(dir, entry.name), depth + 1);
      if (!childEmpty) return false;
    } else {
      return false;
    }
  }
  return true;
}

async function deleteEffectivelyEmptyTree(dir: string, depth = 0): Promise<void> {
  if (depth > 8) return;
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isFile() && isOsJunkFile(entry.name)) {
      await fsp.unlink(full).catch(() => {});
    } else if (entry.isDirectory()) {
      await deleteEffectivelyEmptyTree(full, depth + 1);
    }
  }
  await fsp.rmdir(dir);
}

function isInsideDir(filePath: string, dirPath: string): boolean {
  const rel = path.relative(path.resolve(dirPath), path.resolve(filePath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function toPosixRelative(baseDir: string, fullPath: string): string {
  return path.relative(path.resolve(baseDir), path.resolve(fullPath)).split(path.sep).join("/");
}

async function moveFileHandlingCaseAndExdev(src: string, dest: string): Promise<void> {
  const resolvedSrc = path.resolve(src);
  const resolvedDest = path.resolve(dest);
  if (resolvedSrc === resolvedDest) return;

  await fsp.mkdir(path.dirname(resolvedDest), { recursive: true });

  // Handle case-only renames on case-insensitive filesystems (macOS APFS / Windows NTFS)
  if (resolvedSrc.toLowerCase() === resolvedDest.toLowerCase()) {
    const tempPath = `${resolvedSrc}.musicorbit-rename-${Date.now()}`;
    await fsp.rename(resolvedSrc, tempPath);
    try {
      await fsp.rename(tempPath, resolvedDest);
    } catch (err) {
      await fsp.rename(tempPath, resolvedSrc).catch(() => {});
      throw err;
    }
    return;
  }

  try {
    await fsp.rename(resolvedSrc, resolvedDest);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === "EXDEV") {
      await fsp.copyFile(resolvedSrc, resolvedDest);
      await fsp.unlink(resolvedSrc);
    } else {
      throw err;
    }
  }
}

async function removeEmptyDirUpTo(dir: string, stopAt: string): Promise<void> {
  let current = path.resolve(dir);
  const boundary = path.resolve(stopAt);
  while (current !== boundary && current.startsWith(`${boundary}${path.sep}`)) {
    try {
      const empty = await isEffectivelyEmptyDir(current);
      if (!empty) break;
      await deleteEffectivelyEmptyTree(current);
      current = path.dirname(current);
    } catch {
      break;
    }
  }
}

/**
 * Dry-run planner and playlist-safe executor for organizing files inside MUSIC_DIR
 * according to the user's chosen LibraryOrganizationSettings.
 */
export class LibraryOrganizer {
  private readonly dbContext: DbContext;
  private readonly settingsService: SettingsService;
  private readonly playlistSync?: PlaylistSyncService;
  private readonly activityLog?: ActivityLogService;
  private readonly logger?: FastifyBaseLogger;
  private readonly lastSkippedLogSignatureByUser = new Map<number, string>();

  constructor(deps: LibraryOrganizerDeps) {
    this.dbContext = deps.dbContext;
    this.settingsService = deps.settingsService;
    this.playlistSync = deps.playlistSync;
    this.activityLog = deps.activityLog;
    this.logger = deps.logger;
  }

  private loadIndexedTracks(userId: number): IndexedTrackForOrganize[] {
    return this.dbContext.sqlite
      .prepare(
        `
        SELECT
          t.id,
          t.title,
          t.album_id AS albumId,
          al.title AS albumTitle,
          al.year AS albumYear,
          alb_ar.name AS albumArtistName,
          trk_ar.name AS trackArtistName,
          t.track_number AS trackNumber,
          t.disc_number AS discNumber,
          t.codec AS codec,
          t.bitrate AS bitrate,
          t.sample_rate AS sampleRate,
          t.duration_seconds AS durationSeconds,
          t.file_size AS fileSize,
          t.file_path AS filePath
        FROM tracks t
        JOIN albums al ON al.id = t.album_id
        JOIN artists alb_ar ON alb_ar.id = al.artist_id
        JOIN artists trk_ar ON trk_ar.id = t.artist_id
        WHERE t.user_id = ?
        ORDER BY lower(alb_ar.sort_name) ASC, lower(al.title) ASC, COALESCE(t.disc_number, 1) ASC, COALESCE(t.track_number, 9999) ASC, t.id ASC
      `,
      )
      .all(userId) as IndexedTrackForOrganize[];
  }

  /**
   * Computes a non-destructive preview of every file move/skip/conflict in the user's MUSIC_DIR.
   */
  async preview(options?: OrganizeOptions): Promise<OrganizePreviewResponse> {
    const userId = options?.userId ?? 1;
    const musicDir = this.settingsService.getUserMusicDir(userId);
    const orgSettings = this.settingsService.getLibraryOrganizationSettings(userId);
    const playlistsDir = this.settingsService.getPlaylistSyncSettings(userId).playlistsDir;
    const rows = this.loadIndexedTracks(userId);
    const stabilityWindowMs = options?.stabilityWindowMs ?? DEFAULT_STABILITY_WINDOW_MS;
    const now = Date.now();

    // Determine multi-disc albums from indexed tracks
    const discsByAlbum = new Map<number, Set<number>>();
    for (const row of rows) {
      const set = discsByAlbum.get(row.albumId) ?? new Set<number>();
      if (row.discNumber && row.discNumber > 0) {
        set.add(row.discNumber);
      } else {
        set.add(1);
      }
      discsByAlbum.set(row.albumId, set);
    }

    const items: OrganizeTrackPlanItem[] = [];
    const plannedTargets = new Map<string, OrganizeTrackFileMeta>(); // lowercased target path -> claiming track
    const claimedSongs = new Map<string, OrganizeTrackFileMeta>(); // normalized "artist::title" -> claiming track

    let toMoveCount = 0;
    let alreadyOrganizedCount = 0;
    let skippedUntaggedCount = 0;
    let conflictCount = 0;

    interface PreparedTrack {
      row: IndexedTrackForOrganize;
      currentPath: string;
      currentRelativePath: string;
      stat: fs.Stats;
      missingReason: string | null;
      targetPath: string | null;
      targetRelativePath: string;
      songKey: string | null;
    }

    const toFileMeta = (entry: PreparedTrack, relativePathOverride?: string): OrganizeTrackFileMeta => ({
      trackId: entry.row.id,
      title: entry.row.title,
      artistName: entry.row.albumArtistName,
      albumTitle: entry.row.albumTitle,
      relativePath: relativePathOverride ?? entry.currentRelativePath,
      codec: entry.row.codec,
      bitrate: entry.row.bitrate,
      sampleRate: entry.row.sampleRate,
      durationSeconds: entry.row.durationSeconds,
      fileSize: entry.stat.size || entry.row.fileSize,
    });

    const prepared: PreparedTrack[] = [];

    for (const row of rows) {
      const currentPath = path.resolve(row.filePath);
      if (!isInsideDir(currentPath, musicDir)) continue;
      if (isInsideDir(currentPath, playlistsDir)) continue;

      let stat: fs.Stats;
      try {
        stat = await fsp.stat(currentPath);
        if (!stat.isFile()) continue;
      } catch {
        continue;
      }

      const currentRelativePath = toPosixRelative(musicDir, currentPath);

      if (orgSettings.layoutPreset === "keep_existing") {
        alreadyOrganizedCount += 1;
        continue;
      }

      const ext = path.extname(currentPath).toLowerCase();
      const hasMultipleDiscs = (discsByAlbum.get(row.albumId)?.size ?? 1) > 1;
      const layoutInput = {
        albumArtist: row.albumArtistName,
        trackArtist: row.trackArtistName,
        album: row.albumTitle,
        title: row.title,
        year: row.albumYear,
        trackNumber: row.trackNumber,
        discNumber: row.discNumber,
        hasMultipleDiscs,
        extension: ext,
      };

      const missingReason = getMissingOrganizationTagReason(layoutInput, orgSettings.layoutPreset);
      const relTarget = missingReason ? null : formatTrackRelativePath(layoutInput, orgSettings);
      const targetPath = relTarget ? path.resolve(musicDir, relTarget) : null;
      const targetRelativePath = targetPath
        ? toPosixRelative(musicDir, targetPath)
        : currentRelativePath;
      const songKey = buildSongDuplicateKey(
        row.trackArtistName || row.albumArtistName,
        row.title,
      );

      prepared.push({
        row,
        currentPath,
        currentRelativePath,
        stat,
        missingReason,
        targetPath,
        targetRelativePath,
        songKey,
      });
    }

    // Pass 1: Register already-organized tracks FIRST so existing library tracks always win over
    // newly dropped loose duplicates (even if the duplicate carries a slightly different edition tag).
    const pending: PreparedTrack[] = [];
    for (const entry of prepared) {
      if (!entry.missingReason && entry.targetPath && entry.currentPath === entry.targetPath) {
        alreadyOrganizedCount += 1;
        const meta = toFileMeta(entry, entry.currentRelativePath);
        plannedTargets.set(entry.targetPath.toLowerCase(), meta);
        if (entry.songKey && !claimedSongs.has(entry.songKey)) {
          claimedSongs.set(entry.songKey, meta);
        }
      } else {
        pending.push(entry);
      }
    }

    // Pass 2: Evaluate unorganized tracks in stable creation order (oldest track ID first)
    pending.sort((a, b) => a.row.id - b.row.id);

    for (const entry of pending) {
      const { row, currentPath, currentRelativePath, stat, missingReason, targetPath, targetRelativePath, songKey } =
        entry;

      if (options?.requireStableFiles && now - stat.mtimeMs < stabilityWindowMs) {
        continue;
      }

      const audioFields = {
        codec: row.codec,
        bitrate: row.bitrate,
        sampleRate: row.sampleRate,
        durationSeconds: row.durationSeconds,
        fileSize: stat.size || row.fileSize,
      };

      if (missingReason) {
        skippedUntaggedCount += 1;
        items.push({
          trackId: row.id,
          title: row.title,
          artistName: row.albumArtistName,
          albumTitle: row.albumTitle,
          currentPath,
          currentRelativePath,
          targetPath: currentPath,
          targetRelativePath: currentRelativePath,
          status: "skipped_untagged",
          reason: missingReason,
          ...audioFields,
        });
        continue;
      }

      if (!targetPath) {
        alreadyOrganizedCount += 1;
        continue;
      }

      const targetKey = targetPath.toLowerCase();
      const isCaseOnlyRename = currentPath.toLowerCase() === targetKey;

      // Conflict check 1: another track in this pass already claimed the exact destination path
      const existingTarget = plannedTargets.get(targetKey);
      if (existingTarget) {
        conflictCount += 1;
        items.push({
          trackId: row.id,
          title: row.title,
          artistName: row.albumArtistName,
          albumTitle: row.albumTitle,
          currentPath,
          currentRelativePath,
          targetPath,
          targetRelativePath,
          status: "conflict",
          reason: `Another track in your library already uses "${existingTarget.relativePath}".`,
          conflictKind: "target_path_taken",
          conflictingTrack: existingTarget,
          ...audioFields,
        });
        continue;
      }

      // Conflict check 2: a different file already exists at the destination on disk
      if (!isCaseOnlyRename && fs.existsSync(targetPath)) {
        conflictCount += 1;
        let diskFileSize = 0;
        try {
          const diskStat = await fsp.stat(targetPath);
          diskFileSize = diskStat.size;
        } catch {
          // ignore
        }
        items.push({
          trackId: row.id,
          title: row.title,
          artistName: row.albumArtistName,
          albumTitle: row.albumTitle,
          currentPath,
          currentRelativePath,
          targetPath,
          targetRelativePath,
          status: "conflict",
          reason: `Destination already exists on disk ("${targetRelativePath}").`,
          conflictKind: "disk_file_exists",
          conflictingTrack: {
            relativePath: targetRelativePath,
            codec: null,
            bitrate: null,
            sampleRate: null,
            durationSeconds: null,
            fileSize: diskFileSize,
          },
          ...audioFields,
        });
        continue;
      }

      // Conflict check 3: logical duplicate song (same artist + title already in library, e.g. different edition tag)
      const existingSong = songKey ? claimedSongs.get(songKey) : undefined;
      if (existingSong) {
        conflictCount += 1;
        items.push({
          trackId: row.id,
          title: row.title,
          artistName: row.albumArtistName,
          albumTitle: row.albumTitle,
          currentPath,
          currentRelativePath,
          targetPath,
          targetRelativePath,
          status: "conflict",
          reason: `Duplicate song — already in library as "${existingSong.relativePath}".`,
          conflictKind: "duplicate_song",
          conflictingTrack: existingSong,
          ...audioFields,
        });
        continue;
      }

      const plannedMeta = toFileMeta(entry, targetRelativePath);
      plannedTargets.set(targetKey, plannedMeta);
      if (songKey) {
        claimedSongs.set(songKey, plannedMeta);
      }
      toMoveCount += 1;
      items.push({
        trackId: row.id,
        title: row.title,
        artistName: row.albumArtistName,
        albumTitle: row.albumTitle,
        currentPath,
        currentRelativePath,
        targetPath,
        targetRelativePath,
        status: "move",
        ...audioFields,
      });
    }

    // Order preview items cleanly: moves first, then conflicts, then skipped_untagged
    const orderRank = { move: 0, conflict: 1, skipped_untagged: 2, already_organized: 3 };
    items.sort((a, b) => orderRank[a.status] - orderRank[b.status]);

    return {
      musicDir,
      layoutPreset: orgSettings.layoutPreset,
      totalTracks: toMoveCount + alreadyOrganizedCount + skippedUntaggedCount + conflictCount,
      toMoveCount,
      alreadyOrganizedCount,
      skippedUntaggedCount,
      conflictCount,
      items,
    };
  }

  /**
   * Executes all safe, non-conflicting moves in MUSIC_DIR, updates SQLite file paths
   * in-place (preserving track IDs & playlist links), cleans up empty folders, and
   * re-syncs .m3u8 playlists if enabled.
   */
  async apply(options?: OrganizeOptions): Promise<OrganizeApplyResponse> {
    const userId = options?.userId ?? 1;
    const plan = await this.preview({
      userId,
      requireStableFiles: options?.requireStableFiles,
      stabilityWindowMs: options?.stabilityWindowMs,
    });

    const allowedIds = options?.trackIds ? new Set(options.trackIds) : null;
    const moves = plan.items.filter(
      (item) => item.status === "move" && (!allowedIds || allowedIds.has(item.trackId)),
    );

    const updateTrackPathStmt = this.dbContext.sqlite.prepare(
      "UPDATE tracks SET file_path = ?, file_mtime_ms = ?, updated_at = ? WHERE id = ? AND user_id = ?",
    );

    let movedCount = 0;
    const errors: string[] = [];

    for (const item of moves) {
      try {
        const oldDir = path.dirname(item.currentPath);
        await moveFileHandlingCaseAndExdev(item.currentPath, item.targetPath);

        // Move paired .lrc sidecar file right alongside the relocated audio file
        const oldLrc = getSidecarLrcPath(item.currentPath);
        const newLrc = getSidecarLrcPath(item.targetPath);
        if (fs.existsSync(oldLrc) && path.resolve(oldLrc) !== path.resolve(newLrc)) {
          await moveFileHandlingCaseAndExdev(oldLrc, newLrc).catch(() => {});
        }

        const stat = await fsp.stat(item.targetPath);
        updateTrackPathStmt.run(
          item.targetPath,
          Math.floor(stat.mtimeMs),
          Date.now(),
          item.trackId,
          userId,
        );

        await removeEmptyDirUpTo(oldDir, plan.musicDir);
        movedCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`${item.currentRelativePath}: ${msg}`);
        this.logger?.warn({ err, trackId: item.trackId, userId }, "Failed to organize track");
      }
    }

    let playlistsResynced = false;
    if (movedCount > 0) {
      if (this.playlistSync && this.settingsService.getPlaylistSyncSettings(userId).enabled) {
        try {
          await this.playlistSync.syncAllPlaylists(false, userId);
          playlistsResynced = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          this.logger?.warn({ err, userId }, "Failed to re-sync playlists after organizing library");
          this.activityLog?.warn(
            "playlist",
            `Failed to re-sync playlists after organizing library: ${msg}`,
            { userId, reason: msg },
          );
        }
      }

      this.activityLog?.success(
        "organizer",
        `Organized ${movedCount} ${movedCount === 1 ? "track" : "tracks"} into "${plan.layoutPreset}" layout`,
        {
          userId,
          layoutPreset: plan.layoutPreset,
          movedCount,
          skippedCount: plan.skippedUntaggedCount,
          conflictCount: plan.conflictCount,
          errorCount: errors.length,
          playlistsResynced,
        },
      );
    }

    if (errors.length > 0) {
      this.activityLog?.error(
        "organizer",
        errors.length === 1
          ? `Failed to organize track: ${errors[0]}`
          : `Failed to organize ${errors.length} tracks`,
        {
          userId,
          layoutPreset: plan.layoutPreset,
          errorCount: errors.length,
          errors: errors.slice(0, 15),
        },
      );
    }

    // Surface skipped conflicts / missing-tag files once in Activity Logs so dropped files
    // that cannot be auto-organized never look mysteriously ignored
    const skippedItems = plan.items.filter(
      (i) => i.status === "conflict" || i.status === "skipped_untagged",
    );
    if (skippedItems.length > 0) {
      const signature = skippedItems
        .map((i) => `${i.status}:${i.currentRelativePath}:${i.reason ?? ""}`)
        .sort()
        .join("|");
      if (signature !== this.lastSkippedLogSignatureByUser.get(userId)) {
        this.lastSkippedLogSignatureByUser.set(userId, signature);
        const sample = skippedItems[0]!;
        const summary =
          skippedItems.length === 1
            ? `Skipped organizing "${sample.currentRelativePath}": ${sample.reason ?? sample.status}`
            : `Skipped organizing ${skippedItems.length} files (${plan.conflictCount} conflicts, ${plan.skippedUntaggedCount} missing tags)`;
        this.activityLog?.warn("organizer", summary, {
          userId,
          layoutPreset: plan.layoutPreset,
          items: skippedItems.slice(0, 15).map((i) => ({
            file: i.currentRelativePath,
            status: i.status,
            reason: i.reason,
          })),
        });
      }
    } else {
      this.lastSkippedLogSignatureByUser.delete(userId);
    }

    return {
      movedCount,
      alreadyOrganizedCount: plan.alreadyOrganizedCount,
      skippedCount: plan.skippedUntaggedCount,
      conflictCount: plan.conflictCount,
      errorCount: errors.length,
      errors,
      playlistsResynced,
    };
  }

  /**
   * Migrates playlist memberships, play history, and cached lyrics from a deleted
   * duplicate track onto the kept track, removes the track row, and prunes any
   * now-empty albums/artists for this user. Must run inside an active SQLite transaction
   * or standalone via `sqlite.transaction`.
   */
  private migrateAndDeleteTrackRow(
    userId: number,
    deleteTrackId: number,
    keepTrackId: number | null,
  ): { affectedPlaylistIds: number[]; albumRemoved: boolean } {
    const sqlite = this.dbContext.sqlite;
    const nowMs = Date.now();

    const deletingRow = sqlite
      .prepare("SELECT album_id AS albumId FROM tracks WHERE id = ? AND user_id = ?")
      .get(deleteTrackId, userId) as { albumId: number } | undefined;

    const keepRow =
      keepTrackId !== null
        ? (sqlite
            .prepare(
              "SELECT album_id AS albumId, artist_id AS artistId FROM tracks WHERE id = ? AND user_id = ?",
            )
            .get(keepTrackId, userId) as { albumId: number; artistId: number } | undefined)
        : undefined;

    const playlistRows = sqlite
      .prepare("SELECT id, playlist_id AS playlistId FROM playlist_tracks WHERE track_id = ?")
      .all(deleteTrackId) as Array<{ id: number; playlistId: number }>;

    const affectedPlaylistIds = new Set<number>();
    const hasKeepInPlaylistStmt = sqlite.prepare(
      "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? LIMIT 1",
    );
    const updatePlaylistTrackStmt = sqlite.prepare(
      "UPDATE playlist_tracks SET track_id = ? WHERE id = ?",
    );
    const deletePlaylistTrackStmt = sqlite.prepare("DELETE FROM playlist_tracks WHERE id = ?");

    for (const plRow of playlistRows) {
      affectedPlaylistIds.add(plRow.playlistId);
      if (keepTrackId !== null && keepRow) {
        const alreadyInPlaylist = hasKeepInPlaylistStmt.get(plRow.playlistId, keepTrackId);
        if (alreadyInPlaylist) {
          deletePlaylistTrackStmt.run(plRow.id);
        } else {
          updatePlaylistTrackStmt.run(keepTrackId, plRow.id);
        }
      }
    }

    if (keepTrackId !== null && keepRow) {
      sqlite
        .prepare(
          "UPDATE play_events SET track_id = ?, album_id = ?, artist_id = ? WHERE user_id = ? AND track_id = ?",
        )
        .run(keepTrackId, keepRow.albumId, keepRow.artistId, userId, deleteTrackId);

      sqlite
        .prepare("UPDATE OR IGNORE track_lyrics SET track_id = ? WHERE track_id = ?")
        .run(keepTrackId, deleteTrackId);
    }

    sqlite.prepare("DELETE FROM tracks WHERE id = ? AND user_id = ?").run(deleteTrackId, userId);

    let albumRemoved = false;
    if (deletingRow) {
      const remaining = (
        sqlite
          .prepare("SELECT COUNT(*) AS cnt FROM tracks WHERE album_id = ? AND user_id = ?")
          .get(deletingRow.albumId, userId) as { cnt: number }
      ).cnt;
      if (remaining === 0) {
        sqlite
          .prepare("DELETE FROM albums WHERE id = ? AND user_id = ?")
          .run(deletingRow.albumId, userId);
        albumRemoved = true;
      }
    }

    sqlite
      .prepare(
        `
        DELETE FROM artists
        WHERE user_id = ?
          AND id NOT IN (SELECT DISTINCT artist_id FROM albums WHERE user_id = ?)
          AND id NOT IN (SELECT DISTINCT artist_id FROM tracks WHERE user_id = ?)
      `,
      )
      .run(userId, userId, userId);

    const touchPlaylistStmt = sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?");
    for (const plId of affectedPlaylistIds) {
      touchPlaylistStmt.run(nowMs, plId);
    }

    return {
      affectedPlaylistIds: Array.from(affectedPlaylistIds),
      albumRemoved,
    };
  }

  private async maybeResyncPlaylists(userId: number, skip?: boolean): Promise<boolean> {
    if (skip) return false;
    if (!this.playlistSync || !this.settingsService.getPlaylistSyncSettings(userId).enabled) {
      return false;
    }
    try {
      await this.playlistSync.syncAllPlaylists(false, userId);
      return true;
    } catch (err) {
      this.logger?.warn({ err, userId }, "Failed to re-sync playlists after resolving organizer conflict");
      return false;
    }
  }

  /**
   * Resolves a single organization conflict safely while preserving playlist links,
   * play history, and synced .lrc lyrics wherever possible.
   */
  async resolveConflict(options: {
    userId?: number;
    trackId: number;
    action: OrganizeConflictAction;
    skipPlaylistSync?: boolean;
  }): Promise<OrganizeResolveConflictResponse> {
    const userId = options.userId ?? 1;
    const { trackId, action } = options;
    const plan = await this.preview({ userId });
    const item = plan.items.find((i) => i.trackId === trackId);

    if (!item || item.status !== "conflict") {
      throw new OrganizeConflictError(
        409,
        "This track is no longer in conflict. Refresh the preview and try again.",
      );
    }

    const currentResolved = path.resolve(item.currentPath);
    const targetResolved = path.resolve(item.targetPath);
    if (!isInsideDir(currentResolved, plan.musicDir) || !isInsideDir(targetResolved, plan.musicDir)) {
      throw new OrganizeConflictError(400, "Refusing to modify files outside your Music Directory.");
    }

    const sqlite = this.dbContext.sqlite;

    if (action === "delete_duplicate") {
      const keptTrackId = item.conflictingTrack?.trackId ?? null;

      if (fs.existsSync(currentResolved)) {
        await fsp.unlink(currentResolved);
      }
      const oldLrc = getSidecarLrcPath(currentResolved);
      if (isInsideDir(oldLrc, plan.musicDir) && fs.existsSync(oldLrc)) {
        await fsp.unlink(oldLrc).catch(() => {});
      }

      const tx = sqlite.transaction(() =>
        this.migrateAndDeleteTrackRow(userId, item.trackId, keptTrackId),
      );
      const { affectedPlaylistIds } = tx();

      await removeEmptyDirUpTo(path.dirname(currentResolved), plan.musicDir);
      this.lastSkippedLogSignatureByUser.delete(userId);

      const playlistsResynced =
        affectedPlaylistIds.length > 0
          ? await this.maybeResyncPlaylists(userId, options.skipPlaylistSync)
          : false;

      const message = keptTrackId
        ? `Removed duplicate "${item.currentRelativePath}" and kept "${item.conflictingTrack?.relativePath ?? "existing track"}".`
        : `Removed conflicting file "${item.currentRelativePath}" and kept the file already on disk.`;

      this.activityLog?.success("organizer", message, {
        userId,
        action,
        deletedTrackId: item.trackId,
        keptTrackId: keptTrackId ?? undefined,
      });

      return {
        resolvedTrackId: item.trackId,
        action,
        deletedTrackId: item.trackId,
        keptTrackId: keptTrackId ?? undefined,
        playlistsResynced,
        message,
      };
    }

    if (action === "move_anyway") {
      if (item.conflictKind !== "duplicate_song") {
        throw new OrganizeConflictError(
          400,
          "Keep Both is only available for duplicate-song conflicts where the destination path is free.",
        );
      }

      const isCaseOnlyRename = currentResolved.toLowerCase() === targetResolved.toLowerCase();
      if (!isCaseOnlyRename && fs.existsSync(targetResolved)) {
        throw new OrganizeConflictError(
          409,
          `Destination "${item.targetRelativePath}" already exists on disk. Use Replace Existing or Edit Tags instead.`,
        );
      }

      const collidingRow = sqlite
        .prepare("SELECT id FROM tracks WHERE lower(file_path) = lower(?) AND id != ? LIMIT 1")
        .get(targetResolved, item.trackId) as { id: number } | undefined;
      if (collidingRow) {
        throw new OrganizeConflictError(
          409,
          `Another library track already occupies "${item.targetRelativePath}".`,
        );
      }

      const oldDir = path.dirname(currentResolved);
      await moveFileHandlingCaseAndExdev(currentResolved, targetResolved);

      const oldLrc = getSidecarLrcPath(currentResolved);
      const newLrc = getSidecarLrcPath(targetResolved);
      if (fs.existsSync(oldLrc) && path.resolve(oldLrc) !== path.resolve(newLrc)) {
        await moveFileHandlingCaseAndExdev(oldLrc, newLrc).catch(() => {});
      }

      const stat = await fsp.stat(targetResolved);
      sqlite
        .prepare(
          "UPDATE tracks SET file_path = ?, file_mtime_ms = ?, updated_at = ? WHERE id = ? AND user_id = ?",
        )
        .run(targetResolved, Math.floor(stat.mtimeMs), Date.now(), item.trackId, userId);

      await removeEmptyDirUpTo(oldDir, plan.musicDir);
      this.lastSkippedLogSignatureByUser.delete(userId);
      const playlistsResynced = await this.maybeResyncPlaylists(userId, options.skipPlaylistSync);

      const message = `Moved "${item.currentRelativePath}" to "${item.targetRelativePath}" (kept both copies).`;
      this.activityLog?.success("organizer", message, {
        userId,
        action,
        trackId: item.trackId,
        newRelativePath: item.targetRelativePath,
      });

      return {
        resolvedTrackId: item.trackId,
        action,
        keptTrackId: item.trackId,
        newRelativePath: item.targetRelativePath,
        playlistsResynced,
        message,
      };
    }

    if (action === "replace_existing") {
      const existingTrackId = item.conflictingTrack?.trackId ?? null;

      // Case 1: Untracked file already exists at destination on disk
      if (existingTrackId === null) {
        const ownerRow = sqlite
          .prepare("SELECT id FROM tracks WHERE lower(file_path) = lower(?) AND id != ? LIMIT 1")
          .get(targetResolved, item.trackId) as { id: number } | undefined;
        if (ownerRow) {
          throw new OrganizeConflictError(
            409,
            "Destination is owned by another indexed track. Refresh the preview and try again.",
          );
        }

        const tempBackupPath = `${targetResolved}.musicorbit-replacing-${Date.now()}`;
        const targetExisted = fs.existsSync(targetResolved);
        if (targetExisted) {
          await fsp.rename(targetResolved, tempBackupPath);
        }

        try {
          await moveFileHandlingCaseAndExdev(currentResolved, targetResolved);
          const stat = await fsp.stat(targetResolved);
          sqlite
            .prepare(
              "UPDATE tracks SET file_path = ?, file_mtime_ms = ?, updated_at = ? WHERE id = ? AND user_id = ?",
            )
            .run(targetResolved, Math.floor(stat.mtimeMs), Date.now(), item.trackId, userId);
        } catch (err) {
          if (fs.existsSync(targetResolved) && !fs.existsSync(currentResolved)) {
            await moveFileHandlingCaseAndExdev(targetResolved, currentResolved).catch(() => {});
          }
          if (targetExisted && fs.existsSync(tempBackupPath)) {
            await fsp.rename(tempBackupPath, targetResolved).catch(() => {});
          }
          throw err;
        }

        if (targetExisted && fs.existsSync(tempBackupPath)) {
          await fsp.unlink(tempBackupPath).catch(() => {});
        }

        const oldLrc = getSidecarLrcPath(currentResolved);
        const newLrc = getSidecarLrcPath(targetResolved);
        if (fs.existsSync(oldLrc) && path.resolve(oldLrc) !== path.resolve(newLrc)) {
          await moveFileHandlingCaseAndExdev(oldLrc, newLrc).catch(() => {});
        }

        await removeEmptyDirUpTo(path.dirname(currentResolved), plan.musicDir);
        this.lastSkippedLogSignatureByUser.delete(userId);
        const playlistsResynced = await this.maybeResyncPlaylists(userId, options.skipPlaylistSync);

        const message = `Replaced untracked file at "${item.targetRelativePath}" with "${item.currentRelativePath}".`;
        this.activityLog?.success("organizer", message, {
          userId,
          action,
          keptTrackId: item.trackId,
          newRelativePath: item.targetRelativePath,
        });

        return {
          resolvedTrackId: item.trackId,
          action,
          keptTrackId: item.trackId,
          newRelativePath: item.targetRelativePath,
          playlistsResynced,
          message,
        };
      }

      // Case 2: Another indexed track conflicts (duplicate_song or target_path_taken)
      const existingRow = sqlite
        .prepare("SELECT id, file_path AS filePath FROM tracks WHERE id = ? AND user_id = ?")
        .get(existingTrackId, userId) as { id: number; filePath: string } | undefined;

      if (!existingRow) {
        throw new OrganizeConflictError(
          409,
          "The conflicting track no longer exists. Refresh the preview and try again.",
        );
      }

      const existingResolved = path.resolve(existingRow.filePath);
      if (!isInsideDir(existingResolved, plan.musicDir)) {
        throw new OrganizeConflictError(
          400,
          "Refusing to modify a conflicting file outside your Music Directory.",
        );
      }

      const targetMatchesExisting = targetResolved.toLowerCase() === existingResolved.toLowerCase();
      const targetMatchesCurrent = targetResolved.toLowerCase() === currentResolved.toLowerCase();
      if (!targetMatchesExisting && !targetMatchesCurrent && fs.existsSync(targetResolved)) {
        throw new OrganizeConflictError(
          409,
          `Another file already exists at "${item.targetRelativePath}".`,
        );
      }

      const thirdPartyOwner = sqlite
        .prepare(
          "SELECT id FROM tracks WHERE lower(file_path) = lower(?) AND id NOT IN (?, ?) LIMIT 1",
        )
        .get(targetResolved, item.trackId, existingRow.id) as { id: number } | undefined;
      if (thirdPartyOwner) {
        throw new OrganizeConflictError(
          409,
          `Another library track already occupies "${item.targetRelativePath}".`,
        );
      }

      const tempBackupPath = `${existingResolved}.musicorbit-replacing-${Date.now()}`;
      const existingExisted = fs.existsSync(existingResolved);
      if (existingExisted) {
        await fsp.rename(existingResolved, tempBackupPath);
      }

      try {
        await moveFileHandlingCaseAndExdev(currentResolved, targetResolved);
        const stat = await fsp.stat(targetResolved);
        const nowMs = Date.now();

        const tx = sqlite.transaction(() => {
          this.migrateAndDeleteTrackRow(userId, existingRow.id, item.trackId);
          sqlite
            .prepare(
              "UPDATE tracks SET file_path = ?, file_mtime_ms = ?, updated_at = ? WHERE id = ? AND user_id = ?",
            )
            .run(targetResolved, Math.floor(stat.mtimeMs), nowMs, item.trackId, userId);
        });
        tx();
      } catch (err) {
        if (!targetMatchesCurrent && fs.existsSync(targetResolved) && !fs.existsSync(currentResolved)) {
          await moveFileHandlingCaseAndExdev(targetResolved, currentResolved).catch(() => {});
        }
        if (existingExisted && fs.existsSync(tempBackupPath)) {
          await fsp.rename(tempBackupPath, existingResolved).catch(() => {});
        }
        throw err;
      }

      if (existingExisted && fs.existsSync(tempBackupPath)) {
        await fsp.unlink(tempBackupPath).catch(() => {});
      }

      // Preserve paired .lrc lyrics (prefer incoming track's .lrc; fall back to replaced track's .lrc)
      const oldLrc = getSidecarLrcPath(currentResolved);
      const existingLrc = getSidecarLrcPath(existingResolved);
      const newLrc = getSidecarLrcPath(targetResolved);
      if (fs.existsSync(oldLrc) && path.resolve(oldLrc) !== path.resolve(newLrc)) {
        await moveFileHandlingCaseAndExdev(oldLrc, newLrc).catch(() => {});
        if (
          fs.existsSync(existingLrc) &&
          path.resolve(existingLrc) !== path.resolve(newLrc) &&
          path.resolve(existingLrc) !== path.resolve(oldLrc)
        ) {
          await fsp.unlink(existingLrc).catch(() => {});
        }
      } else if (
        fs.existsSync(existingLrc) &&
        !fs.existsSync(newLrc) &&
        path.resolve(existingLrc) !== path.resolve(newLrc)
      ) {
        await moveFileHandlingCaseAndExdev(existingLrc, newLrc).catch(() => {});
      }

      await removeEmptyDirUpTo(path.dirname(currentResolved), plan.musicDir);
      await removeEmptyDirUpTo(path.dirname(existingResolved), plan.musicDir);
      this.lastSkippedLogSignatureByUser.delete(userId);
      const playlistsResynced = await this.maybeResyncPlaylists(userId, options.skipPlaylistSync);

      const message = `Replaced "${item.conflictingTrack?.relativePath ?? "existing track"}" with "${item.currentRelativePath}" → "${item.targetRelativePath}".`;
      this.activityLog?.success("organizer", message, {
        userId,
        action,
        deletedTrackId: existingRow.id,
        keptTrackId: item.trackId,
        newRelativePath: item.targetRelativePath,
      });

      return {
        resolvedTrackId: item.trackId,
        action,
        deletedTrackId: existingRow.id,
        keptTrackId: item.trackId,
        newRelativePath: item.targetRelativePath,
        playlistsResynced,
        message,
      };
    }

    throw new OrganizeConflictError(400, `Unsupported conflict resolution action: ${String(action)}`);
  }

  /**
   * Resolves multiple organization conflicts in sequence, re-syncing playlists once at the end.
   */
  async resolveConflictsBatch(options: {
    userId?: number;
    resolutions: OrganizeResolveConflictRequest[];
  }): Promise<OrganizeResolveConflictsBatchResponse> {
    const userId = options.userId ?? 1;
    let resolvedCount = 0;
    const errors: string[] = [];

    for (const entry of options.resolutions) {
      try {
        await this.resolveConflict({
          userId,
          trackId: entry.trackId,
          action: entry.action,
          skipPlaylistSync: true,
        });
        resolvedCount += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push(`Track #${entry.trackId}: ${msg}`);
      }
    }

    const playlistsResynced =
      resolvedCount > 0 ? await this.maybeResyncPlaylists(userId, false) : false;

    if (errors.length > 0) {
      this.activityLog?.error(
        "organizer",
        `Batch conflict resolution finished with ${errors.length} ${errors.length === 1 ? "error" : "errors"} (${resolvedCount} resolved)`,
        {
          userId,
          resolvedCount,
          failedCount: errors.length,
          errors: errors.slice(0, 15),
        },
      );
    }

    return {
      resolvedCount,
      failedCount: errors.length,
      errors,
      playlistsResynced,
    };
  }
}
