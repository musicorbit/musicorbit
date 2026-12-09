import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { isAllowedRemoteImageUrl } from "./artistImages.js";

const RETRY_MISS_AFTER_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const MAX_COVER_BYTES = 5 * 1024 * 1024; // 5 MB safety cap
const MAX_NEGATIVE_CACHE_ENTRIES = 2000;
const SKIPPED_VALUES = new Set(["unknown artist", "unknown album", "various artists", "va"]);

interface DeezerAlbumItem {
  title?: string;
  cover_xl?: string;
  cover_big?: string;
  cover_medium?: string;
  artist?: { name?: string };
}

interface DeezerTrackItem {
  title?: string;
  artist?: { name?: string };
  album?: {
    title?: string;
    cover_xl?: string;
    cover_big?: string;
    cover_medium?: string;
  };
}

function normalizeQueryText(raw: string): string {
  return raw
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(
      /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with\b|from\s+the\s+(?:series|motion\s+picture|film|soundtrack)|soundtrack[^)\]]*|remaster(?:ed)?|deluxe|bonus|radio\s+edit|album\s+version|explicit|clean)[^)\]]*[\)\]]/gi,
      " ",
    )
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isUsableCoverUrl(url?: string): url is string {
  if (!url) return false;
  if (url.includes("/images/cover//")) return false;
  return isAllowedRemoteImageUrl(url);
}

function pickCoverUrl(album?: {
  cover_xl?: string;
  cover_big?: string;
  cover_medium?: string;
} | null): string | null {
  if (!album) return null;
  for (const cand of [album.cover_big, album.cover_xl, album.cover_medium]) {
    if (isUsableCoverUrl(cand)) return cand;
  }
  return null;
}

function extensionForMime(mime: string | null): string {
  const lower = mime?.split(";")[0]?.trim().toLowerCase();
  switch (lower) {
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

function textsSimilar(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const aTokens = new Set(a.split(" ").filter((t) => t.length >= 2));
  const bTokens = new Set(b.split(" ").filter((t) => t.length >= 2));
  if (aTokens.size === 0 || bTokens.size === 0) return false;
  let overlap = 0;
  for (const tok of aTokens) {
    if (bTokens.has(tok)) overlap++;
  }
  const ratio = overlap / Math.min(aTokens.size, bTokens.size);
  return ratio >= 0.6;
}

export interface ExternalCoverCacheDeps {
  coversDir: string;
  enabled: boolean;
  logger?: FastifyBaseLogger;
  fetchImpl?: typeof fetch;
}

export interface ExternalCoverQuery {
  artist: string;
  album?: string;
  track?: string;
}

/**
 * Lazily fetches & caches album artwork from Deezer's public API for imported/unowned
 * Recap & Home items so every row can render consistent cover artwork without storing
 * external URLs in SQLite or calling external services on repeat views.
 */
export class ExternalCoverCacheService {
  private readonly coversDir: string;
  private readonly enabled: boolean;
  private readonly logger?: FastifyBaseLogger;
  private readonly fetchImpl: typeof fetch;
  private readonly inFlight = new Map<string, Promise<string | null>>();
  private readonly negativeCache = new Map<string, number>();

  constructor(deps: ExternalCoverCacheDeps) {
    this.coversDir = deps.coversDir;
    this.enabled = deps.enabled;
    this.logger = deps.logger;
    this.fetchImpl = deps.fetchImpl ?? fetch;
  }

  private computeCacheKey(query: ExternalCoverQuery): string | null {
    const artist = query.artist.trim();
    const album = (query.album ?? "").trim();
    const track = (query.track ?? "").trim();

    if (!artist || SKIPPED_VALUES.has(artist.toLowerCase())) return null;
    const usableAlbum = album && !SKIPPED_VALUES.has(album.toLowerCase()) ? album : "";
    const usableTrack = track;
    if (!usableAlbum && !usableTrack) return null;

    // Prefer artist+album cache key so all tracks on the same album share 1 cached cover file
    const basis = usableAlbum
      ? `album::${artist.toLowerCase()}::${usableAlbum.toLowerCase()}`
      : `track::${artist.toLowerCase()}::${usableTrack.toLowerCase()}`;
    return crypto.createHash("sha256").update(basis).digest("hex").slice(0, 16);
  }

  private findCachedFile(hashKey: string): string | null {
    for (const ext of ["jpg", "png", "webp", "gif"]) {
      const candidate = `ext_${hashKey}.${ext}`;
      if (fs.existsSync(path.join(this.coversDir, candidate))) {
        return candidate;
      }
    }
    return null;
  }

  async resolveCover(query: ExternalCoverQuery): Promise<string | null> {
    const hashKey = this.computeCacheKey(query);
    if (!hashKey) return null;

    // 1. Fast path: already cached on disk
    const existingFile = this.findCachedFile(hashKey);
    if (existingFile) return existingFile;

    // 2. Respect offline/privacy setting
    if (!this.enabled) return null;

    // 3. Respect negative cache to avoid hammering Deezer on unfound albums
    const missedAt = this.negativeCache.get(hashKey);
    if (missedAt && Date.now() - missedAt < RETRY_MISS_AFTER_MS) {
      return null;
    }

    // 4. Deduplicate concurrent requests for the same cover
    const pending = this.inFlight.get(hashKey);
    if (pending) return pending;

    const promise = this.fetchAndCache(hashKey, query).finally(() => {
      this.inFlight.delete(hashKey);
    });
    this.inFlight.set(hashKey, promise);
    return promise;
  }

  private recordMiss(hashKey: string): void {
    if (this.negativeCache.size >= MAX_NEGATIVE_CACHE_ENTRIES) {
      const oldestKey = this.negativeCache.keys().next().value;
      if (oldestKey !== undefined) this.negativeCache.delete(oldestKey);
    }
    this.negativeCache.set(hashKey, Date.now());
  }

  private async fetchJson<T>(url: string): Promise<T | null> {
    const res = await this.fetchImpl(url, {
      headers: {
        Accept: "application/json",
        "User-Agent": "MusicOrbit/0.1 (+https://github.com/musicorbit/musicorbit)",
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  }

  private async findAlbumCoverUrl(artist: string, album: string): Promise<string | null> {
    const normArtist = normalizeQueryText(artist);
    const normAlbum = normalizeQueryText(album);
    if (!normAlbum) return null;

    const queries = Array.from(
      new Set([
        `${artist.trim()} ${album.trim()}`.trim(),
        `${normArtist} ${normAlbum}`.trim(),
        normAlbum,
      ]),
    ).filter(Boolean);

    for (const q of queries) {
      const url = `https://api.deezer.com/search/album?q=${encodeURIComponent(q)}&limit=8`;
      const payload = await this.fetchJson<{ data?: DeezerAlbumItem[] }>(url);
      const items = payload?.data ?? [];
      for (const item of items) {
        const coverUrl = pickCoverUrl(item);
        if (!coverUrl || !item.title) continue;
        const candAlbum = normalizeQueryText(item.title);
        const candArtist = normalizeQueryText(item.artist?.name ?? "");
        const albumMatches = textsSimilar(candAlbum, normAlbum);
        const artistMatches = !normArtist || !candArtist || textsSimilar(candArtist, normArtist);
        if (albumMatches && artistMatches) {
          return coverUrl;
        }
      }
      // Soundtrack / compilation fallback: exact/strong album title match even if artist is "Various Artists"
      for (const item of items) {
        const coverUrl = pickCoverUrl(item);
        if (!coverUrl || !item.title) continue;
        const candAlbum = normalizeQueryText(item.title);
        if (candAlbum && normAlbum.length >= 6 && textsSimilar(candAlbum, normAlbum)) {
          return coverUrl;
        }
      }
    }
    return null;
  }

  private async findTrackCoverUrl(artist: string, track: string): Promise<string | null> {
    const normArtist = normalizeQueryText(artist);
    const normTrack = normalizeQueryText(track);
    if (!normTrack) return null;

    const queries = Array.from(
      new Set([`${artist.trim()} ${track.trim()}`.trim(), `${normArtist} ${normTrack}`.trim()]),
    ).filter(Boolean);

    for (const q of queries) {
      const url = `https://api.deezer.com/search/track?q=${encodeURIComponent(q)}&limit=8`;
      const payload = await this.fetchJson<{ data?: DeezerTrackItem[] }>(url);
      const items = payload?.data ?? [];
      for (const item of items) {
        const coverUrl = pickCoverUrl(item.album);
        if (!coverUrl || !item.title) continue;
        const candTrack = normalizeQueryText(item.title);
        const candArtist = normalizeQueryText(item.artist?.name ?? "");
        if (textsSimilar(candTrack, normTrack) && (!normArtist || textsSimilar(candArtist, normArtist))) {
          return coverUrl;
        }
      }
    }
    return null;
  }

  private async fetchAndCache(hashKey: string, query: ExternalCoverQuery): Promise<string | null> {
    try {
      const album = (query.album ?? "").trim();
      const track = (query.track ?? "").trim();
      const usableAlbum = album && !SKIPPED_VALUES.has(album.toLowerCase()) ? album : "";

      let imageUrl: string | null = null;
      if (usableAlbum) {
        imageUrl = await this.findAlbumCoverUrl(query.artist, usableAlbum);
      }
      if (!imageUrl && track) {
        imageUrl = await this.findTrackCoverUrl(query.artist, track);
      }

      if (!imageUrl || !isAllowedRemoteImageUrl(imageUrl)) {
        this.recordMiss(hashKey);
        return null;
      }

      const imgRes = await this.fetchImpl(imageUrl, {
        headers: {
          "User-Agent": "MusicOrbit/0.1 (+https://github.com/musicorbit/musicorbit)",
        },
        signal: AbortSignal.timeout(8000),
      });
      if (!imgRes.ok) {
        this.recordMiss(hashKey);
        return null;
      }

      const mime = imgRes.headers.get("content-type");
      if (mime && !mime.toLowerCase().startsWith("image/")) {
        this.recordMiss(hashKey);
        return null;
      }

      const buf = Buffer.from(await imgRes.arrayBuffer());
      if (buf.length === 0 || buf.length > MAX_COVER_BYTES) {
        this.recordMiss(hashKey);
        return null;
      }

      const ext = extensionForMime(mime);
      const fileName = `ext_${hashKey}.${ext}`;
      await fsp.mkdir(this.coversDir, { recursive: true });
      const destPath = path.join(this.coversDir, fileName);
      const tmpPath = `${destPath}.${process.pid}.${Date.now()}.tmp`;
      await fsp.writeFile(tmpPath, buf);
      await fsp.rename(tmpPath, destPath);
      this.negativeCache.delete(hashKey);
      return fileName;
    } catch (err) {
      this.logger?.debug({ err, query }, "External cover lookup failed");
      this.recordMiss(hashKey);
      return null;
    }
  }
}
