import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type {
  ActivityLogsResponse,
  AlbumDetailResponse,
  AlbumSummary,
  ArtistSummary,
  ImportsListResponse,
  PlaylistDetailResponse,
  PlaylistSummary,
  TrackSummary,
} from "@musicorbit/shared";
import { buildServer, type ServerHandle } from "../server.js";
import { makeSortName } from "./scanner.js";

/**
 * Builds a minimal valid PCM WAV buffer with a RIFF INFO metadata chunk
 * so music-metadata can parse tags and duration without external fixtures.
 */
function createSyntheticWav(tags: {
  title: string;
  artist: string;
  album: string;
  year?: string;
}): Buffer {
  const sampleRate = 8000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = 800; // 0.1 seconds
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);

  // Build LIST/INFO subchunks
  const infoParts: Buffer[] = [Buffer.from("INFO", "ascii")];
  const addInfo = (id: string, value: string) => {
    const strBuf = Buffer.from(`${value}\0`, "utf8");
    const paddedLen = strBuf.length + (strBuf.length % 2);
    const chunk = Buffer.alloc(8 + paddedLen);
    chunk.write(id, 0, 4, "ascii");
    chunk.writeUInt32LE(strBuf.length, 4);
    strBuf.copy(chunk, 8);
    infoParts.push(chunk);
  };

  addInfo("INAM", tags.title);
  addInfo("IART", tags.artist);
  addInfo("IPRD", tags.album);
  if (tags.year) addInfo("ICRD", tags.year);

  const listPayload = Buffer.concat(infoParts);
  const listChunk = Buffer.alloc(8 + listPayload.length);
  listChunk.write("LIST", 0, 4, "ascii");
  listChunk.writeUInt32LE(listPayload.length, 4);
  listPayload.copy(listChunk, 8);

  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write("fmt ", 0, 4, "ascii");
  fmtChunk.writeUInt32LE(16, 4); // PCM chunk size
  fmtChunk.writeUInt16LE(1, 8); // PCM format
  fmtChunk.writeUInt16LE(numChannels, 10);
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 16);
  fmtChunk.writeUInt16LE(numChannels * (bitsPerSample / 8), 20);
  fmtChunk.writeUInt16LE(bitsPerSample, 22);

  const dataChunk = Buffer.alloc(8 + dataSize);
  dataChunk.write("data", 0, 4, "ascii");
  dataChunk.writeUInt32LE(dataSize, 4);

  const body = Buffer.concat([fmtChunk, dataChunk, listChunk]);
  const header = Buffer.alloc(12);
  header.write("RIFF", 0, 4, "ascii");
  header.writeUInt32LE(4 + body.length, 4);
  header.write("WAVE", 8, 4, "ascii");

  return Buffer.concat([header, body]);
}

describe("LibraryScanner & Library API", () => {
  let tmpRoot: string;
  let musicDir: string;
  let dataDir: string;
  let coversDir: string;
  let handle: ServerHandle;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "musicorbit-test-"));
    musicDir = path.join(tmpRoot, "music");
    dataDir = path.join(tmpRoot, "data");
    coversDir = path.join(dataDir, "covers");

    const albumDir = path.join(musicDir, "The Orbiters", "First Light");
    fs.mkdirSync(albumDir, { recursive: true });

    fs.writeFileSync(
      path.join(albumDir, "01 - Sunrise.wav"),
      createSyntheticWav({
        title: "Sunrise",
        artist: "The Orbiters",
        album: "First Light",
        year: "2025",
      }),
    );
    fs.writeFileSync(
      path.join(albumDir, "02 - Horizon.wav"),
      createSyntheticWav({
        title: "Horizon",
        artist: "The Orbiters",
        album: "First Light",
        year: "2025",
      }),
    );
    // Minimal dummy cover image in album directory
    fs.writeFileSync(path.join(albumDir, "cover.jpg"), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));

    handle = await buildServer({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      musicDir,
      dataDir,
      downloadsDir: path.join(tmpRoot, "downloads"),
      autoImportThreshold: 85,
      dbPath: path.join(dataDir, "musicorbit.db"),
      coversDir,
      artistImagesDir: path.join(dataDir, "artist-images"),
      fetchArtistImages: false,
      authEnabled: false,
      webDistDir: null,
      slskdUrl: null,
      slskdApiKey: null,
      version: "0.1.0",
    });
  });

  after(async () => {
    await handle.app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("formats sort names cleanly", () => {
    assert.equal(makeSortName("The Beatles"), "Beatles, The");
    assert.equal(makeSortName("A Perfect Circle"), "Perfect Circle, A");
    assert.equal(makeSortName("Daft Punk"), "Daft Punk");
  });

  it("scans audio files, extracts metadata & cover art, and serves them via REST API", async () => {
    const first = await handle.scanner.runScan();
    assert.equal(first.state, "completed");
    assert.equal(first.filesTotal, 2);
    assert.equal(first.filesAdded, 2);
    assert.equal(first.filesSkipped, 0);
    assert.equal(first.errors.length, 0);

    // Artists endpoint
    const artistsRes = await handle.app.inject({ method: "GET", url: "/api/artists" });
    assert.equal(artistsRes.statusCode, 200);
    const artistsList = artistsRes.json<ArtistSummary[]>();
    assert.equal(artistsList.length, 1);
    assert.equal(artistsList[0]?.name, "The Orbiters");
    assert.equal(artistsList[0]?.sortName, "Orbiters, The");
    assert.equal(artistsList[0]?.albumCount, 1);
    assert.equal(artistsList[0]?.trackCount, 2);

    // Albums endpoint + cached cover hash
    const albumsRes = await handle.app.inject({ method: "GET", url: "/api/albums" });
    assert.equal(albumsRes.statusCode, 200);
    const albumsList = albumsRes.json<AlbumSummary[]>();
    assert.equal(albumsList.length, 1);
    const album = albumsList[0]!;
    assert.equal(album.title, "First Light");
    assert.equal(album.year, 2025);
    assert.equal(album.trackCount, 2);
    assert.ok(album.coverHash);
    assert.ok(album.coverHash.endsWith(".jpg"));
    assert.ok(fs.existsSync(path.join(coversDir, album.coverHash)));

    // Album detail endpoint
    const detailRes = await handle.app.inject({ method: "GET", url: `/api/albums/${album.id}` });
    assert.equal(detailRes.statusCode, 200);
    const detail = detailRes.json<AlbumDetailResponse>();
    assert.equal(detail.tracks.length, 2);
    assert.deepEqual(
      detail.tracks.map((t) => t.title),
      ["Horizon", "Sunrise"],
    );

    // Search query on tracks
    const searchRes = await handle.app.inject({ method: "GET", url: "/api/tracks?q=sun" });
    assert.equal(searchRes.statusCode, 200);
    const searched = searchRes.json<TrackSummary[]>();
    assert.equal(searched.length, 1);
    assert.equal(searched[0]?.title, "Sunrise");
  });

  it("skips unchanged files on incremental rescan and re-indexes on forced rescan", async () => {
    const incremental = await handle.scanner.runScan();
    assert.equal(incremental.state, "completed");
    assert.equal(incremental.filesSkipped, 2);
    assert.equal(incremental.filesAdded, 0);
    assert.equal(incremental.filesUpdated, 0);

    const forced = await handle.scanner.runScan({ force: true });
    assert.equal(forced.state, "completed");
    assert.equal(forced.filesSkipped, 0);
    assert.equal(forced.filesUpdated, 2);
  });

  it("prunes deleted tracks and orphaned albums/artists", async () => {
    const albumDir = path.join(musicDir, "The Orbiters", "First Light");
    fs.unlinkSync(path.join(albumDir, "02 - Horizon.wav"));

    const afterOneDelete = await handle.scanner.runScan();
    assert.equal(afterOneDelete.filesRemoved, 1);
    assert.equal(afterOneDelete.filesSkipped, 1);

    fs.unlinkSync(path.join(albumDir, "01 - Sunrise.wav"));
    const afterAllDeleted = await handle.scanner.runScan();
    assert.equal(afterAllDeleted.filesRemoved, 1);

    const artistsRes = await handle.app.inject({ method: "GET", url: "/api/artists" });
    assert.equal(artistsRes.json<ArtistSummary[]>().length, 0);

    const albumsRes = await handle.app.inject({ method: "GET", url: "/api/albums" });
    assert.equal(albumsRes.json<AlbumSummary[]>().length, 0);
  });

  it("leaves corrupt files untouched on disk, skips indexing them, and records per-file error activity logs", async () => {
    const corruptDir = path.join(musicDir, "Broken");
    fs.mkdirSync(corruptDir, { recursive: true });
    const corruptPath = path.join(corruptDir, "truly-corrupt.flac");
    const garbage = Buffer.from("NOT_A_VALID_FLAC_HEADER_1234567890");
    fs.writeFileSync(corruptPath, garbage);

    const result = await handle.scanner.runScan();
    assert.equal(result.state, "completed");
    assert.equal(result.filesAdded, 0);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0]!, /truly-corrupt\.flac/);
    assert.ok(
      !result.errors[0]!.includes("Invalid or unrecognized audio header"),
      "should not append redundant suffix to magic-byte error",
    );

    // Corrupt file must remain untouched on disk and not be indexed
    assert.equal(fs.existsSync(corruptPath), true);
    assert.deepEqual(fs.readFileSync(corruptPath), garbage);
    const tracksRes = await handle.app.inject({ method: "GET", url: "/api/tracks" });
    assert.equal(tracksRes.json<TrackSummary[]>().length, 0);

    // Individual error event should be logged in Activity Logs under scanner
    const errLogsRes = await handle.app.inject({
      method: "GET",
      url: "/api/system/logs?level=error&category=scanner",
    });
    assert.equal(errLogsRes.statusCode, 200);
    const errLogs = errLogsRes.json<ActivityLogsResponse>();
    const fileErr = errLogs.entries.find((e) => e.message.includes("truly-corrupt.flac"));
    assert.ok(fileErr, "expected per-file error entry in activity logs");
    assert.equal(fileErr.level, "error");
    assert.equal(fileErr.category, "scanner");
    assert.equal(fileErr.details?.file, "Broken/truly-corrupt.flac");
    assert.ok(typeof fileErr.details?.reason === "string" && fileErr.details.reason.length > 0);

    // Summary warning log should include error count and errorDetails
    const warnLogsRes = await handle.app.inject({
      method: "GET",
      url: "/api/system/logs?level=warn&category=scanner",
    });
    assert.equal(warnLogsRes.statusCode, 200);
    const warnLogs = warnLogsRes.json<ActivityLogsResponse>();
    const summaryLog = warnLogs.entries.find((e) => e.message.includes("1 error"));
    assert.ok(summaryLog, "expected scan summary warning with error count");
    assert.equal(summaryLog.details?.errors, 1);
    assert.ok(Array.isArray(summaryLog.details?.errorDetails));
    assert.equal((summaryLog.details?.errorDetails as string[]).length, 1);

    fs.rmSync(corruptDir, { recursive: true, force: true });
  });

  it("surfaces untagged Unknown Artist library tracks in Review Queue API and clears them once deleted", async () => {
    const looseDir = path.join(musicDir, "Loose");
    fs.mkdirSync(looseDir, { recursive: true });
    const untaggedPath = path.join(looseDir, "mystery-track.wav");
    fs.writeFileSync(
      untaggedPath,
      createSyntheticWav({
        title: "Mystery Track",
        artist: "",
        album: "Loose",
      }),
    );

    const scanRes = await handle.scanner.runScan();
    assert.equal(scanRes.filesAdded, 1);

    const importsRes = await handle.app.inject({
      method: "GET",
      url: "/api/imports?status=needs_review",
    });
    assert.equal(importsRes.statusCode, 200);
    const body = importsRes.json<ImportsListResponse>();
    assert.equal(body.needsReviewCount, 0);
    assert.equal(body.untaggedTracksCount, 1);
    assert.equal(body.untaggedTracks?.length, 1);
    const untagged = body.untaggedTracks![0]!;
    assert.equal(untagged.title, "Mystery Track");
    assert.equal(untagged.artistName, "Unknown Artist");
    assert.equal(untagged.relativePath, "Loose/mystery-track.wav");
    assert.equal(untagged.missingReason, "Missing Artist tag");

    const delRes = await handle.app.inject({
      method: "DELETE",
      url: `/api/tracks/${untagged.trackId}`,
    });
    assert.equal(delRes.statusCode, 200);

    const afterRes = await handle.app.inject({
      method: "GET",
      url: "/api/imports?status=needs_review",
    });
    const afterBody = afterRes.json<ImportsListResponse>();
    assert.equal(afterBody.untaggedTracksCount, 0);
    assert.equal(afterBody.untaggedTracks?.length, 0);

    fs.rmSync(looseDir, { recursive: true, force: true });
  });

  it("preserves playlist tracks when files leave musicDir and auto-restores them (including '(with ...)' titles) on rescan", async () => {
    const kygoDir = path.join(musicDir, "Kygo", "Stargazing");
    fs.mkdirSync(kygoDir, { recursive: true });
    const kygoPath = path.join(kygoDir, "01 - It Ain't Me.wav");
    fs.writeFileSync(
      kygoPath,
      createSyntheticWav({
        title: "It Ain't Me",
        artist: "Kygo",
        album: "Stargazing",
        year: "2017",
      }),
    );

    await handle.scanner.runScan();
    const initialTracks = (await handle.app.inject({ method: "GET", url: "/api/tracks" })).json<
      TrackSummary[]
    >();
    const kygoTrack = initialTracks.find((t) => t.title === "It Ain't Me");
    assert.ok(kygoTrack, "expected Kygo track indexed");

    // Import a CSV playlist containing BOTH the owned track and a missing Spotify "(with ...)" track
    const csv = [
      "Track Name,Artist Name(s),Album Name",
      "\"It Ain't Me (with Selena Gomez)\",\"Kygo;Selena Gomez\",\"Stargazing\"",
      "\"One Kiss (with Dua Lipa)\",\"Calvin Harris;Dua Lipa\",\"One Kiss\"",
    ].join("\n");
    const impRes = await handle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: { name: "Heart", format: "csv", content: csv },
    });
    assert.equal(impRes.statusCode, 201);
    const playlist = impRes.json<{ playlist: PlaylistSummary }>().playlist;
    assert.equal(playlist.trackCount, 1);
    assert.equal(playlist.missingCount, 1);

    // Simulate removing all files from /music and scanning
    fs.rmSync(kygoDir, { recursive: true, force: true });
    const removedScan = await handle.scanner.runScan();
    assert.equal(removedScan.filesRemoved, 1);

    // Playlist must preserve "It Ain't Me" in missingTracks instead of wiping it via ON DELETE CASCADE
    const afterRemoveDetail = (
      await handle.app.inject({ method: "GET", url: `/api/playlists/${playlist.id}` })
    ).json<PlaylistDetailResponse>();
    assert.equal(afterRemoveDetail.tracks.length, 0);
    assert.equal(afterRemoveDetail.missingTracks.length, 2);

    // Add both songs back into /music (in different folders) and run a normal library scan
    const restoredDir = path.join(musicDir, "Restored");
    fs.mkdirSync(restoredDir, { recursive: true });
    fs.writeFileSync(
      path.join(restoredDir, "It Ain't Me.wav"),
      createSyntheticWav({
        title: "It Ain't Me",
        artist: "Kygo",
        album: "Stargazing",
        year: "2017",
      }),
    );
    fs.writeFileSync(
      path.join(restoredDir, "One Kiss.wav"),
      createSyntheticWav({
        title: "One Kiss",
        artist: "Calvin Harris",
        album: "One Kiss",
        year: "2018",
      }),
    );

    const restoredScan = await handle.scanner.runScan();
    assert.equal(restoredScan.filesAdded, 2);

    // Both tracks should automatically return to playable playlist tracks with 0 missing!
    const finalDetail = (
      await handle.app.inject({ method: "GET", url: `/api/playlists/${playlist.id}` })
    ).json<PlaylistDetailResponse>();
    assert.equal(finalDetail.tracks.length, 2);
    assert.equal(finalDetail.missingTracks.length, 0);

    fs.rmSync(restoredDir, { recursive: true, force: true });
  });
});
