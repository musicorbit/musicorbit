import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { TrackMetadataResponse, TrackMetadataSuggestion } from "@musicorbit/shared";
import type { DbContext } from "../db/index.js";
import type { ActivityLogService } from "../services/activityLog.js";
import { MAX_ARTIST_IMAGE_BYTES } from "../services/artistImages.js";
import { getRequestUser } from "../services/authHelpers.js";
import {
  isAllowedCoverArtUrl,
  type MetadataLookupService,
} from "../services/metadataLookup.js";
import type { LibraryScanner } from "../services/scanner.js";
import {
  clearEmbeddedCover,
  readFullTrackMetadata,
  writeEmbeddedCover,
  writeFullTrackMetadata,
} from "../services/tagWriter.js";

export interface MetadataRouteDeps {
  dbContext: DbContext;
  scanner: LibraryScanner;
  metadataLookup: MetadataLookupService;
  activityLog?: ActivityLogService;
  fetchImpl?: typeof fetch;
}

const idParamSchema = z.object({
  id: z.coerce.number().int().positive(),
});

const lookupQuerySchema = z.object({
  provider: z.enum(["deezer", "musicbrainz", "lrclib"]).default("deezer"),
  title: z.string().trim().optional(),
  artist: z.string().trim().optional(),
  album: z.string().trim().optional(),
});

const coverFromUrlBodySchema = z.object({
  imageUrl: z.string().url(),
});

const nullablePosInt = z.number().int().positive().nullable();

const updateMetadataBodySchema = z.object({
  title: z.string().trim().min(1),
  artists: z.string(),
  albumArtist: z.string(),
  album: z.string(),
  trackNumber: nullablePosInt,
  trackTotal: nullablePosInt,
  discNumber: nullablePosInt,
  discTotal: nullablePosInt,
  year: z.number().int().min(1800).max(2200).nullable(),
  genres: z.string(),
  composers: z.string(),
  bpm: z.number().int().min(1).max(999).nullable(),
  grouping: z.string(),
  publisher: z.string(),
  comment: z.string(),
  lyrics: z.string(),
  musicBrainzTrackId: z.string(),
  musicBrainzReleaseId: z.string(),
  musicBrainzArtistId: z.string(),
  musicBrainzReleaseArtistId: z.string(),
});

const ALLOWED_COVER_MIMES = new Set([
  "image/jpeg",
  "image/jpg",
  "image/png",
  "image/webp",
  "image/gif",
]);

export async function registerMetadataRoutes(
  app: FastifyInstance,
  deps: MetadataRouteDeps,
): Promise<void> {
  const { dbContext, scanner, metadataLookup, activityLog } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const { sqlite } = dbContext;

  const logAndFormatTagError = (
    action: string,
    filePath: string,
    trackId: number,
    userId: number,
    err: unknown,
  ): string => {
    const raw = err instanceof Error ? err.message : String(err);
    const basename = path.basename(filePath);
    const message = `Could not ${action} "${basename}": ${raw}`;
    app.log.warn({ err, trackId, userId, filePath }, message);
    activityLog?.error("metadata", message, {
      userId,
      trackId,
      file: basename,
      filePath,
      reason: raw,
    });
    return message;
  };

  const lookupTrack = (id: number, userId: number) =>
    sqlite
      .prepare(
        "SELECT id, album_id AS albumId, file_path AS filePath FROM tracks WHERE id = ? AND user_id = ?",
      )
      .get(id, userId) as { id: number; albumId: number; filePath: string } | undefined;

  // Read every embedded tag + technical audio property directly from the file on disk
  app.get("/api/tracks/:id/metadata", async (request, reply): Promise<TrackMetadataResponse> => {
    const user = getRequestUser(request);
    const parsed = idParamSchema.safeParse(request.params);
    if (!parsed.success) {
      return reply.code(400).send({ error: "Invalid track ID" });
    }

    const row = lookupTrack(parsed.data.id, user.id);
    if (!row) {
      return reply.code(404).send({ error: "Track not found" });
    }
    if (!fs.existsSync(row.filePath)) {
      return reply.code(404).send({ error: "Audio file missing on disk" });
    }

    try {
      return await readFullTrackMetadata(row.id, row.albumId, row.filePath);
    } catch (err) {
      const msg = logAndFormatTagError("read metadata for", row.filePath, row.id, user.id, err);
      return reply.code(422).send({ error: msg });
    }
  });

  // Update embedded audio metadata in place and re-index SQLite immediately
  app.put("/api/tracks/:id/metadata", async (request, reply): Promise<TrackMetadataResponse> => {
    const user = getRequestUser(request);
    const parsedId = idParamSchema.safeParse(request.params);
    if (!parsedId.success) {
      return reply.code(400).send({ error: "Invalid track ID" });
    }

    const parsedBody = updateMetadataBodySchema.safeParse(request.body);
    if (!parsedBody.success) {
      return reply.code(400).send({
        error: "Invalid metadata fields",
        details: parsedBody.error.flatten().fieldErrors,
      });
    }

    const row = lookupTrack(parsedId.data.id, user.id);
    if (!row) {
      return reply.code(404).send({ error: "Track not found" });
    }
    if (!fs.existsSync(row.filePath)) {
      return reply.code(404).send({ error: "Audio file missing on disk" });
    }

    try {
      writeFullTrackMetadata(row.filePath, parsedBody.data);
    } catch (err) {
      const msg = logAndFormatTagError("save metadata to", row.filePath, row.id, user.id, err);
      return reply.code(422).send({ error: msg });
    }

    // Re-scan this user's library so SQLite picks up updated artist, album, title, year, genre, track numbers
    await scanner.runScan({ force: true, userId: user.id });

    activityLog?.success("metadata", `Updated metadata for "${path.basename(row.filePath)}"`, {
      userId: user.id,
      trackId: row.id,
      title: parsedBody.data.title,
      artist: parsedBody.data.artists || parsedBody.data.albumArtist,
      album: parsedBody.data.album,
    });

    const refreshed = lookupTrack(row.id, user.id);
    try {
      return await readFullTrackMetadata(row.id, refreshed?.albumId ?? row.albumId, row.filePath);
    } catch (err) {
      const msg = logAndFormatTagError("re-read metadata for", row.filePath, row.id, user.id, err);
      return reply.code(422).send({ error: msg });
    }
  });

  // Embed custom cover art directly inside the audio file
  app.put("/api/tracks/:id/cover", async (request, reply): Promise<TrackMetadataResponse> => {
    const user = getRequestUser(request);
    const parsedId = idParamSchema.safeParse(request.params);
    if (!parsedId.success) {
      return reply.code(400).send({ error: "Invalid track ID" });
    }

    const row = lookupTrack(parsedId.data.id, user.id);
    if (!row) {
      return reply.code(404).send({ error: "Track not found" });
    }
    if (!fs.existsSync(row.filePath)) {
      return reply.code(404).send({ error: "Audio file missing on disk" });
    }

    const rawMime = (request.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
    if (!ALLOWED_COVER_MIMES.has(rawMime)) {
      return reply.code(400).send({
        error: "Unsupported image format. Please upload a JPEG, PNG, WebP, or GIF image.",
      });
    }

    const body = request.body;
    if (!Buffer.isBuffer(body) || body.length === 0 || body.length > MAX_ARTIST_IMAGE_BYTES) {
      return reply.code(400).send({ error: "Image must be non-empty and 5 MB or smaller." });
    }

    try {
      writeEmbeddedCover(row.filePath, new Uint8Array(body), rawMime);
    } catch (err) {
      const msg = logAndFormatTagError("embed cover art into", row.filePath, row.id, user.id, err);
      return reply.code(422).send({ error: msg });
    }
    await scanner.runScan({ force: true, userId: user.id });

    activityLog?.success("metadata", `Embedded custom cover art into "${path.basename(row.filePath)}"`, {
      userId: user.id,
      trackId: row.id,
      mime: rawMime,
      bytes: body.length,
    });

    const refreshed = lookupTrack(row.id, user.id);
    return readFullTrackMetadata(row.id, refreshed?.albumId ?? row.albumId, row.filePath);
  });

  // Remove embedded cover art from the audio file
  app.delete("/api/tracks/:id/cover", async (request, reply): Promise<TrackMetadataResponse> => {
    const user = getRequestUser(request);
    const parsedId = idParamSchema.safeParse(request.params);
    if (!parsedId.success) {
      return reply.code(400).send({ error: "Invalid track ID" });
    }

    const row = lookupTrack(parsedId.data.id, user.id);
    if (!row) {
      return reply.code(404).send({ error: "Track not found" });
    }
    if (!fs.existsSync(row.filePath)) {
      return reply.code(404).send({ error: "Audio file missing on disk" });
    }

    try {
      clearEmbeddedCover(row.filePath);
    } catch (err) {
      const msg = logAndFormatTagError("remove cover art from", row.filePath, row.id, user.id, err);
      return reply.code(422).send({ error: msg });
    }
    await scanner.runScan({ force: true, userId: user.id });

    activityLog?.info("metadata", `Removed embedded cover art from "${path.basename(row.filePath)}"`, {
      userId: user.id,
      trackId: row.id,
    });

    const refreshed = lookupTrack(row.id, user.id);
    return readFullTrackMetadata(row.id, refreshed?.albumId ?? row.albumId, row.filePath);
  });

  // Fetch suggested metadata from Deezer, MusicBrainz, or LRCLIB for selective field-by-field diffing
  app.get(
    "/api/tracks/:id/metadata/lookup",
    async (request, reply): Promise<TrackMetadataSuggestion[]> => {
      const user = getRequestUser(request);
      const parsedId = idParamSchema.safeParse(request.params);
      if (!parsedId.success) {
        return reply.code(400).send({ error: "Invalid track ID" });
      }

      const row = lookupTrack(parsedId.data.id, user.id);
      if (!row) {
        return reply.code(404).send({ error: "Track not found" });
      }

      const query = lookupQuerySchema.parse(request.query);
      let title = query.title;
      let artist = query.artist;
      let album = query.album;

      if (!title && !artist && fs.existsSync(row.filePath)) {
        const current = await readFullTrackMetadata(row.id, row.albumId, row.filePath);
        title = current.tags.title;
        artist = current.tags.artists || current.tags.albumArtist;
        album = current.tags.album;
      }

      try {
        return await metadataLookup.lookup({
          provider: query.provider,
          title,
          artist,
          album,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Metadata lookup failed";
        activityLog?.warn("metadata", `Metadata lookup failed (${query.provider}): ${msg}`, {
          userId: user.id,
          trackId: row.id,
          provider: query.provider,
          title,
          artist,
          album,
          reason: msg,
        });
        return reply.code(502).send({ error: msg });
      }
    },
  );

  // Download cover art from an allowlisted CDN (Deezer / Cover Art Archive) and embed into the file
  app.post(
    "/api/tracks/:id/cover/from-url",
    async (request, reply): Promise<TrackMetadataResponse> => {
      const user = getRequestUser(request);
      const parsedId = idParamSchema.safeParse(request.params);
      if (!parsedId.success) {
        return reply.code(400).send({ error: "Invalid track ID" });
      }

      const parsedBody = coverFromUrlBodySchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply.code(400).send({ error: "A valid imageUrl is required." });
      }

      if (!isAllowedCoverArtUrl(parsedBody.data.imageUrl)) {
        return reply.code(400).send({
          error: "Cover URL must be an HTTPS Deezer or Cover Art Archive URL.",
        });
      }

      const row = lookupTrack(parsedId.data.id, user.id);
      if (!row) {
        return reply.code(404).send({ error: "Track not found" });
      }
      if (!fs.existsSync(row.filePath)) {
        return reply.code(404).send({ error: "Audio file missing on disk" });
      }

      let imgRes: Response;
      try {
        imgRes = await fetchImpl(parsedBody.data.imageUrl, {
          signal: AbortSignal.timeout(8000),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        activityLog?.warn(
          "metadata",
          `Failed to download cover art for "${path.basename(row.filePath)}": ${msg}`,
          {
            userId: user.id,
            trackId: row.id,
            imageUrl: parsedBody.data.imageUrl,
            reason: msg,
          },
        );
        return reply.code(502).send({ error: `Failed to download cover: ${msg}` });
      }
      if (!imgRes.ok) {
        activityLog?.warn(
          "metadata",
          `Failed to download cover art for "${path.basename(row.filePath)}" (HTTP ${imgRes.status})`,
          {
            userId: user.id,
            trackId: row.id,
            imageUrl: parsedBody.data.imageUrl,
            status: imgRes.status,
          },
        );
        return reply.code(502).send({ error: `Failed to download cover (HTTP ${imgRes.status})` });
      }

      const mime = (imgRes.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
      if (!ALLOWED_COVER_MIMES.has(mime)) {
        return reply.code(400).send({ error: "Remote URL did not return a supported image." });
      }

      const bytes = new Uint8Array(await imgRes.arrayBuffer());
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARTIST_IMAGE_BYTES) {
        return reply.code(400).send({ error: "Cover art must be non-empty and 5 MB or smaller." });
      }

      try {
        writeEmbeddedCover(row.filePath, bytes, mime);
      } catch (err) {
        const msg = logAndFormatTagError(
          "embed remote cover art into",
          row.filePath,
          row.id,
          user.id,
          err,
        );
        return reply.code(422).send({ error: msg });
      }
      await scanner.runScan({ force: true, userId: user.id });

      activityLog?.success(
        "metadata",
        `Embedded remote cover art into "${path.basename(row.filePath)}"`,
        {
          userId: user.id,
          trackId: row.id,
          imageUrl: parsedBody.data.imageUrl,
        },
      );

      const refreshed = lookupTrack(row.id, user.id);
      return readFullTrackMetadata(row.id, refreshed?.albumId ?? row.albumId, row.filePath);
    },
  );
}
