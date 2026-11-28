import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  parseFile,
  parseStream,
  type IAudioMetadata,
  type IOptions,
} from "music-metadata";

export const AUDIO_MIME_TYPES: Record<string, string> = {
  ".flac": "audio/flac",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
};

function detectAudioMimeFromHeader(header: Buffer, bytesRead: number): string | undefined {
  if (bytesRead < 4) return undefined;

  const fourCC = header.subarray(0, 4).toString("ascii");
  if (fourCC === "fLaC") return "audio/flac";
  if (fourCC === "OggS") return "audio/ogg";
  if (fourCC === "RIFF" && bytesRead >= 12 && header.subarray(8, 12).toString("ascii") === "WAVE") {
    return "audio/wav";
  }
  if (
    fourCC === "FORM" &&
    bytesRead >= 12 &&
    (header.subarray(8, 12).toString("ascii") === "AIFF" ||
      header.subarray(8, 12).toString("ascii") === "AIFC")
  ) {
    return "audio/aiff";
  }
  // ISO Base Media / MP4 / M4A / ALAC: 4-byte box size (e.g. 00 00 00 18) + "ftyp"
  if (bytesRead >= 8 && header.subarray(4, 8).toString("ascii") === "ftyp") {
    return "audio/mp4";
  }
  // MP3 ID3v2 header or MPEG frame sync
  if (header.subarray(0, 3).toString("ascii") === "ID3") {
    return "audio/mpeg";
  }
  if (header[0] === 0xff && ((header[1] ?? 0) & 0xe0) === 0xe0) {
    return "audio/mpeg";
  }
  return undefined;
}

/**
 * Sniffs the true audio container MIME type from the file's leading magic bytes.
 * Handles mislabeled files such as MP4/M4A (`00 00 00 18 ftyp...`) saved as `.flac`.
 */
export async function sniffAudioMimeFromMagicBytes(filePath: string): Promise<string | undefined> {
  const fh = await fsp.open(filePath, "r");
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await fh.read(header, 0, 16, 0);
    return detectAudioMimeFromHeader(header, bytesRead);
  } finally {
    await fh.close();
  }
}

/**
 * Synchronous magic-byte sniff mapped to node-taglib-sharp's registered MIME types
 * (note: TagLib registers `taglib/flac` / `audio/x-flac` rather than `audio/flac`).
 */
export function sniffTagLibMimeSync(filePath: string): string | undefined {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(16);
    const bytesRead = fs.readSync(fd, header, 0, 16, 0);
    const mime = detectAudioMimeFromHeader(header, bytesRead);
    if (!mime) return undefined;
    if (mime === "audio/flac") return "taglib/flac";
    return mime;
  } catch {
    return undefined;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Parses audio metadata with automatic magic-byte fallback when a file's extension
 * disagrees with its actual container bytes (e.g., an M4A/MP4/ALAC or MP3 file saved
 * with a `.flac` extension, which otherwise fails with `FourCC contains invalid characters`).
 */
export async function parseAudioMetadata(
  filePath: string,
  options?: IOptions,
): Promise<IAudioMetadata> {
  try {
    const primaryMeta = await parseFile(filePath, options);
    if (primaryMeta.format.container || primaryMeta.format.codec) {
      return primaryMeta;
    }
    throw new Error("Invalid or unrecognized audio header");
  } catch (primaryErr) {
    let size: number | undefined;
    let sniffedMime: string | undefined;
    try {
      const stat = await fsp.stat(filePath);
      size = stat.size;
      sniffedMime = await sniffAudioMimeFromMagicBytes(filePath);
    } catch {
      throw primaryErr;
    }

    // Pipe through PassThrough so music-metadata cannot inspect ReadStream.path
    // and get misled by the wrong filename extension again.
    const fileStream = fs.createReadStream(filePath);
    const neutralStream = fileStream.pipe(new PassThrough());
    try {
      const fallbackMeta = await parseStream(
        neutralStream,
        {
          ...(sniffedMime ? { mimeType: sniffedMime } : {}),
          ...(size !== undefined ? { size } : {}),
        },
        options,
      );
      if (!fallbackMeta.format.container && !fallbackMeta.format.codec) {
        throw new Error("Failed to determine audio format");
      }
      return fallbackMeta;
    } catch (fallbackErr) {
      const rawMsg =
        primaryErr instanceof Error ? primaryErr.message : String(primaryErr);
      const fallbackMsg =
        fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      const ext = path.extname(filePath).toLowerCase() || "audio";

      if (
        rawMsg.includes("FourCC contains invalid characters") ||
        rawMsg.includes("Invalid") ||
        fallbackMsg.includes("Failed to determine audio format")
      ) {
        const suffix =
          rawMsg && rawMsg !== "Invalid or unrecognized audio header" ? `: ${rawMsg}` : "";
        throw new Error(
          `Corrupted or unrecognized audio header (file is not valid ${ext})${suffix}`,
        );
      }
      throw primaryErr;
    } finally {
      fileStream.destroy();
      neutralStream.destroy();
    }
  }
}

/**
 * Resolves the HTTP Content-Type for streaming an audio file.
 * Prefers the detected codec/container when a file was mislabeled with the wrong
 * extension (e.g. an AAC/MP4 stream stored inside a `.flac` file), while falling
 * back cleanly to extension-based MIME types.
 */
export function resolveAudioContentType(
  filePath: string,
  codec?: string | null,
  isTranscodedCache = false,
): string {
  const ext = path.extname(filePath).toLowerCase();
  if (isTranscodedCache) {
    return AUDIO_MIME_TYPES[ext] ?? "audio/flac";
  }

  const normCodec = (codec ?? "").trim().toLowerCase();
  if (normCodec) {
    if (normCodec.includes("flac")) return "audio/flac";
    if (normCodec.includes("mpeg 1") || normCodec.includes("mpeg 2") || normCodec.includes("mp3")) {
      return "audio/mpeg";
    }
    if (
      normCodec.includes("aac") ||
      normCodec.includes("mpeg-4") ||
      normCodec.includes("mp4") ||
      normCodec.includes("alac")
    ) {
      return "audio/mp4";
    }
    if (normCodec.includes("opus") || normCodec.includes("vorbis")) {
      return "audio/ogg";
    }
    if (normCodec.includes("pcm") || normCodec.includes("wav")) {
      return "audio/wav";
    }
  }

  return AUDIO_MIME_TYPES[ext] ?? "application/octet-stream";
}
