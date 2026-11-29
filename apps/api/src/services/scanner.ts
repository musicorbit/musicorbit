import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, inArray, notInArray } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { ScanStatusResponse } from "@musicorbit/shared";
import type { DbContext } from "../db/index.js";
import { albums, artists, scanJobs, tracks } from "../db/schema.js";
import type { ActivityLogService } from "./activityLog.js";
import { cleanArtistName, extractPrimaryArtistName } from "./artistNormalization.js";
import { parseAudioMetadata } from "./audioMetadata.js";

export const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  ".flac",
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".wav",
]);

const FOLDER_COVER_NAMES = [
  "cover.jpg",
  "cover.jpeg",
  "cover.png",
  "cover.webp",
  "folder.jpg",
  "folder.jpeg",
  "folder.png",
  "front.jpg",
  "front.jpeg",
  "front.png",
];

const IGNORED_DIRS = new Set(["@eaDir", ".Spotlight-V100", ".Trashes", "__MACOSX"]);
const MAX_RECORDED_ERRORS = 50;

interface DiscoveredFile {
  filePath: string;
  size: number;
  mtimeMs: number;
}

/**
 * Generates a sort-friendly artist name:
 * "The Beatles" -> "Beatles, The"
 */
export function makeSortName(name: string): string {
  const trimmed = name.trim();
  const match = /^(the|a|an)\s+(.+)$/i.exec(trimmed);
  if (match && match[1] && match[2]) {
    return `${match[2]}, ${match[1]}`;
  }
  return trimmed;
}

function extensionForMime(mime?: string): string {
  switch (mime?.toLowerCase()) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/jpeg":
    case "image/jpg":
    default:
      return "jpg";
  }
}

/**
 * Hashes cover bytes with SHA-256 and stores them once in coversDir.
 * Identical covers across tracks of the same album reuse the same cached file.
 */
async function cacheCoverArt(
  coversDir: string,
  bytes: Uint8Array,
  ext: string,
): Promise<string> {
  await fsp.mkdir(coversDir, { recursive: true });
  const hash = crypto.createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  const fileName = `${hash}.${ext}`;
  const dest = path.join(coversDir, fileName);

  if (!fs.existsSync(dest)) {
    await fsp.writeFile(dest, bytes);
  }
  return fileName;
}

/**
 * Recursively discovers supported audio files under rootDir.
 */
async function discoverAudioFiles(rootDir: string): Promise<DiscoveredFile[]> {
  const found: DiscoveredFile[] = [];

  async function walk(dir: string): Promise<void> {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!SUPPORTED_AUDIO_EXTENSIONS.has(ext)) {
          continue;
        }
        const stat = await fsp.stat(fullPath);
        found.push({
          filePath: fullPath,
          size: stat.size,
          mtimeMs: Math.trunc(stat.mtimeMs),
        });
      }
    }
  }

  await walk(rootDir);
  found.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return found;
}

async function findFolderCover(
  dir: string,
  coversDir: string,
  dirCache: Map<string, string | null>,
): Promise<string | null> {
  if (dirCache.has(dir)) {
    return dirCache.get(dir) ?? null;
  }

  let entries: string[];
  try {
    entries = await fsp.readdir(dir);
  } catch {
    dirCache.set(dir, null);
    return null;
  }

  const lowerToActual = new Map<string, string>();
  for (const name of entries) {
    lowerToActual.set(name.toLowerCase(), name);
  }

  for (const candidate of FOLDER_COVER_NAMES) {
    const actual = lowerToActual.get(candidate);
    if (!actual) continue;
    try {
      const fullPath = path.join(dir, actual);
      const bytes = await fsp.readFile(fullPath);
      const ext = path.extname(actual).slice(1).toLowerCase() || "jpg";
      const normalizedExt = ext === "jpeg" ? "jpg" : ext;
      const hashName = await cacheCoverArt(coversDir, bytes, normalizedExt);
      dirCache.set(dir, hashName);
      return hashName;
    } catch {
      // Ignore unreadable cover files and keep scanning
    }
  }

  dirCache.set(dir, null);
  return null;
}

export interface LibraryScannerDeps {
  dbContext: DbContext;
  musicDir: string;
  getMusicDir?: () => string;
  getUserMusicDir?: (userId: number) => string;
  coversDir: string;
  activityLog?: ActivityLogService;
  logger?: FastifyBaseLogger;
}

export class LibraryScanner {
  private readonly dbContext: DbContext;
  private readonly getMusicDirFn: () => string;
  private readonly getUserMusicDirFn?: (userId: number) => string;
  private readonly coversDir: string;
  private readonly activityLog?: ActivityLogService;
  private readonly logger?: FastifyBaseLogger;
  private readonly activePromises = new Map<number, Promise<ScanStatusResponse>>();
  private readonly currentStatuses = new Map<number, ScanStatusResponse>();
  private onTracksAddedCallback?: (addedTrackIds: number[], userId: number) => void;
  private onLibraryChangedCallback?: (
    summary: { addedTrackIds: number[]; updatedCount: number; removedCount: number },
    userId: number,
  ) => void;

  constructor(deps: LibraryScannerDeps) {
    this.dbContext = deps.dbContext;
    this.getMusicDirFn = deps.getMusicDir ?? (() => deps.musicDir);
    this.getUserMusicDirFn = deps.getUserMusicDir;
    this.coversDir = deps.coversDir;
    this.activityLog = deps.activityLog;
    this.logger = deps.logger;
  }

  setOnTracksAdded(cb: (addedTrackIds: number[], userId: number) => void): void {
    this.onTracksAddedCallback = cb;
  }

  setOnLibraryChanged(
    cb: (
      summary: { addedTrackIds: number[]; updatedCount: number; removedCount: number },
      userId: number,
    ) => void,
  ): void {
    this.onLibraryChangedCallback = cb;
  }

  private resolveMusicDir(userId: number): string {
    if (this.getUserMusicDirFn) {
      return this.getUserMusicDirFn(userId);
    }
    return this.getMusicDirFn();
  }

  /**
   * Returns live progress if a scan is running for this user, or the latest completed scan from SQLite.
   */
  getStatus(userId = 1): ScanStatusResponse {
    const live = this.currentStatuses.get(userId);
    if (live) {
      return { ...live, errors: [...live.errors] };
    }

    const lastJob = this.dbContext.db
      .select()
      .from(scanJobs)
      .where(eq(scanJobs.userId, userId))
      .orderBy(desc(scanJobs.id))
      .limit(1)
      .get();

    if (!lastJob) {
      return {
        state: "idle",
        jobId: null,
        startedAt: null,
        finishedAt: null,
        filesTotal: 0,
        filesProcessed: 0,
        filesAdded: 0,
        filesUpdated: 0,
        filesSkipped: 0,
        filesRemoved: 0,
        errors: [],
      };
    }

    const state =
      lastJob.status === "completed" || lastJob.status === "failed"
        ? lastJob.status
        : "idle";

    return {
      state,
      jobId: lastJob.id,
      startedAt: lastJob.startedAt.toISOString(),
      finishedAt: lastJob.finishedAt ? lastJob.finishedAt.toISOString() : null,
      filesTotal: lastJob.filesTotal,
      filesProcessed: lastJob.filesProcessed,
      filesAdded: lastJob.filesAdded,
      filesUpdated: lastJob.filesUpdated,
      filesSkipped: lastJob.filesSkipped,
      filesRemoved: lastJob.filesRemoved,
      errors: lastJob.errorMessage ? [lastJob.errorMessage] : [],
    };
  }

  /**
   * Starts a background scan for the given user if one is not already running.
   */
  startScan(options?: { force?: boolean; userId?: number }): {
    started: boolean;
    status: ScanStatusResponse;
  } {
    const userId = options?.userId ?? 1;
    if (this.activePromises.has(userId)) {
      return { started: false, status: this.getStatus(userId) };
    }

    const promise = this.runScan(options);
    // Prevent unhandled rejection warnings when triggered fire-and-forget from an HTTP route
    promise.catch(() => {});
    return { started: true, status: this.getStatus(userId) };
  }

  /**
   * Runs a full or incremental scan for the given user and resolves when finished.
   */
  async runScan(options?: {
    force?: boolean;
    quietIfNoChanges?: boolean;
    skipPostScanHooks?: boolean;
    userId?: number;
  }): Promise<ScanStatusResponse> {
    const userId = options?.userId ?? 1;
    const existingPromise = this.activePromises.get(userId);
    if (existingPromise) {
      return existingPromise;
    }

    const force = Boolean(options?.force);
    const quietIfNoChanges = Boolean(options?.quietIfNoChanges);
    const skipPostScanHooks = Boolean(options?.skipPostScanHooks);
    const targetMusicDir = this.resolveMusicDir(userId);
    const startedAt = new Date();
    const inserted = this.dbContext.db
      .insert(scanJobs)
      .values({
        userId,
        status: "running",
        startedAt,
      })
      .returning({ id: scanJobs.id })
      .get();

    const jobId = inserted.id;
    const status: ScanStatusResponse = {
      state: "running",
      jobId,
      startedAt: startedAt.toISOString(),
      finishedAt: null,
      filesTotal: 0,
      filesProcessed: 0,
      filesAdded: 0,
      filesUpdated: 0,
      filesSkipped: 0,
      filesRemoved: 0,
      errors: [],
    };
    this.currentStatuses.set(userId, status);

    const runPromise = (async () => {
      try {
        if (!fs.existsSync(targetMusicDir)) {
          throw new Error(`Music directory does not exist: ${targetMusicDir}`);
        }

        const discovered = await discoverAudioFiles(targetMusicDir);
        status.filesTotal = discovered.length;

        // Snapshot existing tracks for this user for fast O(1) incremental diffing
        const existingRows = this.dbContext.db
          .select({
            id: tracks.id,
            filePath: tracks.filePath,
            fileSize: tracks.fileSize,
            fileMtimeMs: tracks.fileMtimeMs,
          })
          .from(tracks)
          .where(eq(tracks.userId, userId))
          .all();

        const existingByPath = new Map(existingRows.map((row) => [row.filePath, row]));
        const seenPaths = new Set<string>();
        const folderCoverCache = new Map<string, string | null>();
        const addedTrackIds: number[] = [];

        for (const file of discovered) {
          seenPaths.add(file.filePath);
          const existing = existingByPath.get(file.filePath);

          // Incremental skip: unchanged size + mtime means no need to re-parse audio tags
          if (
            !force &&
            existing &&
            existing.fileSize === file.size &&
            existing.fileMtimeMs === file.mtimeMs
          ) {
            status.filesSkipped += 1;
            status.filesProcessed += 1;
            continue;
          }

          try {
            const trackId = await this.indexFile(
              file,
              existing?.id ?? null,
              folderCoverCache,
              userId,
              targetMusicDir,
            );
            if (existing) {
              status.filesUpdated += 1;
            } else {
              status.filesAdded += 1;
              if (trackId !== null) addedTrackIds.push(trackId);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const rel = path.relative(targetMusicDir, file.filePath);
            this.logger?.warn({ err, file: rel, userId }, "Failed to index audio file");
            if (status.errors.length < MAX_RECORDED_ERRORS) {
              status.errors.push(`${rel}: ${msg}`);
            }
            if (!quietIfNoChanges && status.errors.length <= 15) {
              this.activityLog?.error("scanner", `Failed to scan "${rel}": ${msg}`, {
                userId,
                file: rel,
                reason: msg,
              });
            }
          }

          status.filesProcessed += 1;
        }

        // Prune tracks belonging to this user whose files were deleted or moved out of their MUSIC_DIR
        const missingIds = existingRows
          .filter((row) => !seenPaths.has(row.filePath))
          .map((row) => row.id);

        if (missingIds.length > 0) {
          // Preserve playlist memberships in playlist_missing_tracks before pruning removed disk files
          // so emptying/remounting/moving MUSIC_DIR never permanently wipes playlists via ON DELETE CASCADE.
          if (!skipPostScanHooks) {
            this.preservePrunedPlaylistTracks(missingIds, userId);
          }

          // Delete in chunks to stay comfortably below SQLite's bind parameter limit
          for (let i = 0; i < missingIds.length; i += 500) {
            const chunk = missingIds.slice(i, i + 500);
            this.dbContext.db
              .delete(tracks)
              .where(and(eq(tracks.userId, userId), inArray(tracks.id, chunk)))
              .run();
          }
          status.filesRemoved = missingIds.length;
        }

        this.consolidateCaseDuplicateArtists(userId);
        this.pruneOrphans(userId);

        status.state = "completed";
        status.finishedAt = new Date().toISOString();
        this.persistJob(status);
        const hasChanges =
          status.filesAdded > 0 ||
          status.filesUpdated > 0 ||
          status.filesRemoved > 0 ||
          status.errors.length > 0;
        if (!quietIfNoChanges || hasChanges) {
          this.activityLog?.log(
            status.errors.length > 0 ? "warn" : "success",
            "scanner",
            `${force ? "Full" : "Library"} scan completed: ${status.filesAdded} added, ${status.filesUpdated} updated, ${status.filesRemoved} removed, ${status.filesSkipped} unchanged${status.errors.length > 0 ? `, ${status.errors.length} ${status.errors.length === 1 ? "error" : "errors"}` : ""}`,
            {
              userId,
              musicDir: targetMusicDir,
              total: status.filesTotal,
              added: status.filesAdded,
              updated: status.filesUpdated,
              removed: status.filesRemoved,
              skipped: status.filesSkipped,
              errors: status.errors.length,
              ...(status.errors.length > 0 ? { errorDetails: status.errors.slice(0, 15) } : {}),
            },
          );
        }
        if (!skipPostScanHooks && addedTrackIds.length > 0 && this.onTracksAddedCallback) {
          try {
            this.onTracksAddedCallback(addedTrackIds, userId);
          } catch {
            // Non-fatal hook error
          }
        }
        if (
          !skipPostScanHooks &&
          (addedTrackIds.length > 0 || status.filesUpdated > 0 || status.filesRemoved > 0) &&
          this.onLibraryChangedCallback
        ) {
          try {
            this.onLibraryChangedCallback(
              {
                addedTrackIds,
                updatedCount: status.filesUpdated,
                removedCount: status.filesRemoved,
              },
              userId,
            );
          } catch {
            // Non-fatal hook error
          }
        }
        return this.getStatus(userId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        status.state = "failed";
        status.finishedAt = new Date().toISOString();
        if (status.errors.length < MAX_RECORDED_ERRORS) {
          status.errors.push(msg);
        }
        this.persistJob(status, msg);
        this.activityLog?.error("scanner", `Library scan failed: ${msg}`, {
          userId,
          musicDir: targetMusicDir,
        });
        return this.getStatus(userId);
      } finally {
        this.activePromises.delete(userId);
      }
    })();

    this.activePromises.set(userId, runPromise);
    return runPromise;
  }

  private async indexFile(
    file: DiscoveredFile,
    existingTrackId: number | null,
    folderCoverCache: Map<string, string | null>,
    userId: number,
    targetMusicDir: string,
  ): Promise<number | null> {
    const metadata = await parseAudioMetadata(file.filePath, { duration: true });
    const { common, format } = metadata;

    const fallbackTitle = path.basename(file.filePath, path.extname(file.filePath));
    const parentDir = path.dirname(file.filePath);
    const parentFolderName = path.basename(parentDir);

    const title = common.title?.trim() || fallbackTitle;
    const rawTrackArtist = cleanArtistName(
      common.artist?.trim() || common.albumartist?.trim() || "",
    );
    const trackArtistName = rawTrackArtist || "Unknown Artist";
    // Group albums by Album Artist; when ALBUMARTIST is absent, strip `feat.`/multi-value
    // credits so featured singles file under the primary artist rather than spawning duplicates.
    const explicitAlbumArtist = cleanArtistName(common.albumartist ?? "");
    const primaryFallbackArtist = extractPrimaryArtistName(
      common.artist ?? "",
      common.artists,
    );
    const albumArtistName =
      explicitAlbumArtist || primaryFallbackArtist || trackArtistName || "Unknown Artist";
    const albumTitle =
      cleanArtistName(common.album ?? "") ||
      (parentDir !== targetMusicDir ? parentFolderName : "Unknown Album");

    // Extract cover art: embedded picture takes precedence over folder cover file
    let coverHash: string | null = null;
    const embeddedPicture = common.picture?.[0];
    if (embeddedPicture && embeddedPicture.data.length > 0) {
      coverHash = await cacheCoverArt(
        this.coversDir,
        embeddedPicture.data,
        extensionForMime(embeddedPicture.format),
      );
    } else {
      coverHash = await findFolderCover(parentDir, this.coversDir, folderCoverCache);
    }

    const now = new Date();
    const albumArtistId = this.upsertArtist(
      userId,
      albumArtistName,
      common.musicbrainz_artistid?.[0] ?? null,
      now,
    );
    const trackArtistId =
      trackArtistName === albumArtistName
        ? albumArtistId
        : this.upsertArtist(userId, trackArtistName, null, now);

    const year = common.year && common.year > 0 ? common.year : null;
    const genre = common.genre?.[0]?.trim() || null;
    const albumId = this.upsertAlbum(
      {
        userId,
        title: albumTitle,
        artistId: albumArtistId,
        year,
        genre,
        coverHash,
        mbid: common.musicbrainz_albumid ?? null,
      },
      now,
    );

    const codec = format.codec ?? format.container ?? null;
    const bitrate = format.bitrate ? Math.round(format.bitrate) : null;
    const sampleRate = format.sampleRate ? Math.round(format.sampleRate) : null;
    const durationSeconds = format.duration ?? null;
    const trackNumber = common.track.no ?? null;
    const discNumber = common.disk.no ?? null;
    const trackMbid = common.musicbrainz_recordingid ?? null;

    if (existingTrackId !== null) {
      this.dbContext.db
        .update(tracks)
        .set({
          title,
          albumId,
          artistId: trackArtistId,
          trackNumber,
          discNumber,
          durationSeconds,
          codec,
          bitrate,
          sampleRate,
          fileSize: file.size,
          fileMtimeMs: file.mtimeMs,
          mbid: trackMbid,
          updatedAt: now,
        })
        .where(eq(tracks.id, existingTrackId))
        .run();
      return existingTrackId;
    } else {
      const inserted = this.dbContext.db
        .insert(tracks)
        .values({
          userId,
          title,
          albumId,
          artistId: trackArtistId,
          trackNumber,
          discNumber,
          durationSeconds,
          codec,
          bitrate,
          sampleRate,
          filePath: file.filePath,
          fileSize: file.size,
          fileMtimeMs: file.mtimeMs,
          mbid: trackMbid,
          createdAt: now,
          updatedAt: now,
        })
        .returning({ id: tracks.id })
        .get();
      return inserted?.id ?? null;
    }
  }

  private upsertArtist(userId: number, rawName: string, mbid: string | null, now: Date): number {
    const name = cleanArtistName(rawName) || "Unknown Artist";
    // Case-insensitive lookup prevents duplicate artists/folders like "Lady GaGa" vs "Lady Gaga"
    const existing = this.dbContext.sqlite
      .prepare(
        "SELECT id, mbid FROM artists WHERE user_id = ? AND lower(trim(name)) = lower(?) ORDER BY id ASC LIMIT 1",
      )
      .get(userId, name) as { id: number; mbid: string | null } | undefined;

    if (existing) {
      if (mbid && !existing.mbid) {
        this.dbContext.db
          .update(artists)
          .set({ mbid, updatedAt: now })
          .where(eq(artists.id, existing.id))
          .run();
      }
      return existing.id;
    }

    const inserted = this.dbContext.db
      .insert(artists)
      .values({
        userId,
        name,
        sortName: makeSortName(name),
        mbid,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: artists.id })
      .get();

    return inserted.id;
  }

  /**
   * Merges any pre-existing case-only duplicate artist rows (e.g. "Lady GaGa" & "Lady Gaga")
   * for the given user into a single canonical artist, merging any duplicate albums cleanly.
   */
  private consolidateCaseDuplicateArtists(userId: number): void {
    const sqlite = this.dbContext.sqlite;
    const rows = sqlite
      .prepare(
        `
        SELECT
          ar.id,
          ar.name,
          ar.mbid,
          ar.image_hash AS imageHash,
          (SELECT COUNT(*) FROM tracks t WHERE t.artist_id = ar.id AND t.user_id = ar.user_id) +
          (SELECT COUNT(*) FROM albums al WHERE al.artist_id = ar.id AND al.user_id = ar.user_id) AS weight
        FROM artists ar
        WHERE ar.user_id = ?
      `,
      )
      .all(userId) as Array<{
      id: number;
      name: string;
      mbid: string | null;
      imageHash: string | null;
      weight: number;
    }>;

    const groups = new Map<string, typeof rows>();
    for (const r of rows) {
      const key = cleanArtistName(r.name).toLowerCase();
      const bucket = groups.get(key) ?? [];
      bucket.push(r);
      groups.set(key, bucket);
    }

    // Score casing naturalness so "Lady Gaga" wins ties over "Lady GaGa" or "LADY GAGA"
    const casingScore = (name: string): number => {
      const words = name.split(/\s+/).filter(Boolean);
      let anomalies = 0;
      for (const w of words) {
        if (w.length >= 3 && /[a-z][A-Z]/.test(w)) anomalies += 2; // camelCase like "GaGa"
        if (w.length >= 4 && w === w.toUpperCase()) anomalies += 1; // ALL CAPS
      }
      return -anomalies;
    };

    const mergeTx = sqlite.transaction(() => {
      for (const group of groups.values()) {
        if (group.length < 2) continue;

        group.sort((a, b) => {
          if (b.weight !== a.weight) return b.weight - a.weight;
          const cDiff = casingScore(b.name) - casingScore(a.name);
          if (cDiff !== 0) return cDiff;
          return a.id - b.id;
        });

        const winner = group[0]!;
        const losers = group.slice(1);

        for (const loser of losers) {
          // Carry over mbid / portrait image if winner doesn't have one
          if (!winner.mbid && loser.mbid) {
            sqlite.prepare("UPDATE artists SET mbid = ? WHERE id = ?").run(loser.mbid, winner.id);
            winner.mbid = loser.mbid;
          }
          if (!winner.imageHash && loser.imageHash) {
            sqlite
              .prepare("UPDATE artists SET image_hash = ? WHERE id = ?")
              .run(loser.imageHash, winner.id);
            winner.imageHash = loser.imageHash;
          }

          // Re-point or merge albums belonging to loser
          const loserAlbums = sqlite
            .prepare("SELECT id, title, year, genre, cover_hash AS coverHash, mbid FROM albums WHERE artist_id = ? AND user_id = ?")
            .all(loser.id, userId) as Array<{
            id: number;
            title: string;
            year: number | null;
            genre: string | null;
            coverHash: string | null;
            mbid: string | null;
          }>;

          for (const al of loserAlbums) {
            const matchingWinnerAlbum = sqlite
              .prepare(
                "SELECT id, year, genre, cover_hash AS coverHash, mbid FROM albums WHERE artist_id = ? AND user_id = ? AND lower(trim(title)) = lower(?) LIMIT 1",
              )
              .get(winner.id, userId, cleanArtistName(al.title)) as
              | {
                  id: number;
                  year: number | null;
                  genre: string | null;
                  coverHash: string | null;
                  mbid: string | null;
                }
              | undefined;

            if (matchingWinnerAlbum) {
              sqlite
                .prepare("UPDATE tracks SET album_id = ? WHERE album_id = ? AND user_id = ?")
                .run(matchingWinnerAlbum.id, al.id, userId);
              sqlite
                .prepare("UPDATE play_events SET album_id = ?, artist_id = ? WHERE album_id = ? AND user_id = ?")
                .run(matchingWinnerAlbum.id, winner.id, al.id, userId);
              sqlite
                .prepare(
                  "UPDATE albums SET year = COALESCE(year, ?), genre = COALESCE(genre, ?), cover_hash = COALESCE(cover_hash, ?), mbid = COALESCE(mbid, ?) WHERE id = ?",
                )
                .run(al.year, al.genre, al.coverHash, al.mbid, matchingWinnerAlbum.id);
              sqlite.prepare("DELETE FROM albums WHERE id = ?").run(al.id);
            } else {
              sqlite
                .prepare("UPDATE albums SET artist_id = ? WHERE id = ?")
                .run(winner.id, al.id);
            }
          }

          sqlite
            .prepare("UPDATE tracks SET artist_id = ? WHERE artist_id = ? AND user_id = ?")
            .run(winner.id, loser.id, userId);
          sqlite
            .prepare("UPDATE play_events SET artist_id = ? WHERE artist_id = ? AND user_id = ?")
            .run(winner.id, loser.id, userId);
          sqlite.prepare("DELETE FROM artists WHERE id = ? AND user_id = ?").run(loser.id, userId);
          this.activityLog?.info(
            "scanner",
            `Merged case-duplicate artist "${loser.name}" into "${winner.name}"`,
            { userId, from: loser.name, into: winner.name },
          );
        }
      }
    });
    mergeTx();
  }

  private upsertAlbum(
    input: {
      userId: number;
      title: string;
      artistId: number;
      year: number | null;
      genre: string | null;
      coverHash: string | null;
      mbid: string | null;
    },
    now: Date,
  ): number {
    const cleanTitle = cleanArtistName(input.title) || "Unknown Album";
    const existing = this.dbContext.sqlite
      .prepare(
        "SELECT id, year, genre, cover_hash AS coverHash, mbid FROM albums WHERE artist_id = ? AND lower(trim(title)) = lower(?) ORDER BY id ASC LIMIT 1",
      )
      .get(input.artistId, cleanTitle) as
      | {
          id: number;
          year: number | null;
          genre: string | null;
          coverHash: string | null;
          mbid: string | null;
        }
      | undefined;

    if (existing) {
      const nextYear = input.year ?? existing.year;
      const nextGenre = input.genre ?? existing.genre;
      const nextCover = input.coverHash ?? existing.coverHash;
      const nextMbid = input.mbid ?? existing.mbid;

      if (
        nextYear !== existing.year ||
        nextGenre !== existing.genre ||
        nextCover !== existing.coverHash ||
        nextMbid !== existing.mbid
      ) {
        this.dbContext.db
          .update(albums)
          .set({
            year: nextYear,
            genre: nextGenre,
            coverHash: nextCover,
            mbid: nextMbid,
            updatedAt: now,
          })
          .where(eq(albums.id, existing.id))
          .run();
      }
      return existing.id;
    }

    const inserted = this.dbContext.db
      .insert(albums)
      .values({
        userId: input.userId,
        title: cleanTitle,
        artistId: input.artistId,
        year: input.year,
        genre: input.genre,
        coverHash: input.coverHash,
        mbid: input.mbid,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: albums.id })
      .get();

    return inserted.id;
  }

  /**
   * Removes orphaned albums and artists belonging to this user that no longer contain tracks.
   */
  /**
   * Snapshots playlist entries referencing tracks about to be pruned from disk into
   * playlist_missing_tracks so playlists never lose songs when files are temporarily
   * removed, relocated externally, or a storage volume remounts.
   */
  private preservePrunedPlaylistTracks(missingIds: number[], userId: number): number {
    if (missingIds.length === 0) return 0;
    const sqlite = this.dbContext.sqlite;
    const now = Date.now();
    let preserved = 0;
    const touchedPlaylists = new Set<number>();

    const checkDupStmt = sqlite.prepare(
      `
      SELECT 1 FROM playlist_missing_tracks
      WHERE playlist_id = ? AND lower(trim(title)) = lower(trim(?)) AND lower(trim(artist)) = lower(trim(?))
      LIMIT 1
    `,
    );
    const insertMissingStmt = sqlite.prepare(
      `
      INSERT INTO playlist_missing_tracks (playlist_id, position, title, artist, album, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'missing', ?)
    `,
    );
    const touchPlaylistStmt = sqlite.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?");

    const tx = sqlite.transaction(() => {
      for (let i = 0; i < missingIds.length; i += 500) {
        const chunk = missingIds.slice(i, i + 500);
        const placeholders = chunk.map(() => "?").join(",");
        const rows = sqlite
          .prepare(
            `
            SELECT
              pt.playlist_id AS playlistId,
              pt.position AS position,
              t.title AS title,
              ar.name AS artistName,
              al.title AS albumTitle
            FROM playlist_tracks pt
            JOIN playlists p ON p.id = pt.playlist_id
            JOIN tracks t ON t.id = pt.track_id
            JOIN artists ar ON ar.id = t.artist_id
            JOIN albums al ON al.id = t.album_id
            WHERE p.user_id = ? AND pt.track_id IN (${placeholders})
            ORDER BY pt.playlist_id ASC, pt.position ASC
          `,
          )
          .all(userId, ...chunk) as Array<{
          playlistId: number;
          position: number;
          title: string;
          artistName: string;
          albumTitle: string;
        }>;

        for (const row of rows) {
          if (checkDupStmt.get(row.playlistId, row.title, row.artistName)) {
            continue;
          }
          insertMissingStmt.run(
            row.playlistId,
            row.position,
            row.title,
            row.artistName,
            row.albumTitle,
            now,
          );
          touchedPlaylists.add(row.playlistId);
          preserved += 1;
        }
      }

      for (const playlistId of touchedPlaylists) {
        touchPlaylistStmt.run(now, playlistId);
      }
    });
    tx();

    if (preserved > 0) {
      this.activityLog?.info(
        "playlist",
        `Preserved ${preserved} playlist ${preserved === 1 ? "track" : "tracks"} as missing after source files left Music Directory`,
        { userId, preserved, playlistsAffected: touchedPlaylists.size },
      );
    }

    return preserved;
  }

  private pruneOrphans(userId: number): void {
    const activeAlbumIds = this.dbContext.db
      .selectDistinct({ albumId: tracks.albumId })
      .from(tracks)
      .where(eq(tracks.userId, userId))
      .all()
      .map((r) => r.albumId);

    if (activeAlbumIds.length === 0) {
      this.dbContext.db.delete(albums).where(eq(albums.userId, userId)).run();
    } else {
      this.dbContext.db
        .delete(albums)
        .where(and(eq(albums.userId, userId), notInArray(albums.id, activeAlbumIds)))
        .run();
    }

    const albumArtistIds = this.dbContext.db
      .selectDistinct({ artistId: albums.artistId })
      .from(albums)
      .where(eq(albums.userId, userId))
      .all()
      .map((r) => r.artistId);
    const trackArtistIds = this.dbContext.db
      .selectDistinct({ artistId: tracks.artistId })
      .from(tracks)
      .where(eq(tracks.userId, userId))
      .all()
      .map((r) => r.artistId);
    const activeArtistIds = Array.from(new Set([...albumArtistIds, ...trackArtistIds]));

    if (activeArtistIds.length === 0) {
      this.dbContext.db.delete(artists).where(eq(artists.userId, userId)).run();
    } else {
      this.dbContext.db
        .delete(artists)
        .where(and(eq(artists.userId, userId), notInArray(artists.id, activeArtistIds)))
        .run();
    }
  }

  private persistJob(status: ScanStatusResponse, errorMessage?: string): void {
    if (status.jobId === null) return;
    this.dbContext.db
      .update(scanJobs)
      .set({
        status: status.state,
        finishedAt: status.finishedAt ? new Date(status.finishedAt) : null,
        filesTotal: status.filesTotal,
        filesProcessed: status.filesProcessed,
        filesAdded: status.filesAdded,
        filesUpdated: status.filesUpdated,
        filesSkipped: status.filesSkipped,
        filesRemoved: status.filesRemoved,
        errorMessage:
          errorMessage ?? (status.errors.length > 0 ? status.errors.join("\n") : null),
      })
      .where(eq(scanJobs.id, status.jobId))
      .run();
  }
}
