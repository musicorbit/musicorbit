import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type {
  AuthStatusResponse,
  ImportM3u8Response,
  PlaylistDetailResponse,
  PlaylistSummary,
  TrackSummary,
} from "@musicorbit/shared";
import { buildServer, type ServerHandle } from "../server.js";
import { writeAudioTags } from "../services/tagWriter.js";

function createMinimalWav(numSamples = 800): Buffer {
  const sampleRate = 8000;
  const dataSize = numSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, 4, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, 4, "ascii");
  buf.write("fmt ", 12, 4, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, 4, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

describe("Playlists (M3U8) & Optional Auth", () => {
  let tmpRoot: string;
  let playlistHandle: ServerHandle;
  let authHandle: ServerHandle;
  let trackIds: number[] = [];

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "musicorbit-step6-"));
    const musicDir = path.join(tmpRoot, "music");
    const albumDir = path.join(musicDir, "Orbit", "TestAlbum");
    fs.mkdirSync(albumDir, { recursive: true });
    const alphaPath = path.join(albumDir, "01 - Alpha.wav");
    const betaPath = path.join(albumDir, "02 - Beta.wav");
    fs.writeFileSync(alphaPath, createMinimalWav());
    fs.writeFileSync(betaPath, createMinimalWav());
    writeAudioTags(alphaPath, {
      title: "Alpha",
      artist: "Orbit",
      albumArtist: "Orbit",
      album: "TestAlbum",
      year: 2025,
      trackNumber: 1,
      discNumber: 1,
    });
    writeAudioTags(betaPath, {
      title: "Beta",
      artist: "Orbit",
      albumArtist: "Orbit",
      album: "TestAlbum",
      year: 2025,
      trackNumber: 2,
      discNumber: 1,
    });

    playlistHandle = await buildServer({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      musicDir,
      dataDir: path.join(tmpRoot, "data-pl"),
      downloadsDir: path.join(tmpRoot, "downloads-pl"),
      autoImportThreshold: 85,
      dbPath: path.join(tmpRoot, "data-pl", "musicorbit.db"),
      coversDir: path.join(tmpRoot, "data-pl", "covers"),
      artistImagesDir: path.join(tmpRoot, "data-pl", "artist-images"),
      fetchArtistImages: false,
      authEnabled: false,
      webDistDir: null,
      slskdUrl: null,
      slskdApiKey: null,
      version: "0.1.0",
    });

    await playlistHandle.scanner.runScan();
    const trRes = await playlistHandle.app.inject({ method: "GET", url: "/api/tracks" });
    trackIds = trRes.json<TrackSummary[]>().map((t) => t.id);

    authHandle = await buildServer({
      port: 0,
      host: "127.0.0.1",
      logLevel: "silent",
      musicDir,
      dataDir: path.join(tmpRoot, "data-auth"),
      downloadsDir: path.join(tmpRoot, "downloads-auth"),
      autoImportThreshold: 85,
      dbPath: path.join(tmpRoot, "data-auth", "musicorbit.db"),
      coversDir: path.join(tmpRoot, "data-auth", "covers"),
      artistImagesDir: path.join(tmpRoot, "data-auth", "artist-images"),
      fetchArtistImages: false,
      authEnabled: true,
      webDistDir: null,
      slskdUrl: null,
      slskdApiKey: null,
      version: "0.1.0",
    });
  });

  after(async () => {
    await playlistHandle.app.close();
    await authHandle.app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("creates, reorders, exports (.m3u8), and imports playlists", async () => {
    // Create playlist
    const createRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists",
      payload: { name: "Favorites", description: "Top picks" },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json<PlaylistSummary>();
    assert.equal(created.name, "Favorites");

    // Add both tracks
    const addRes = await playlistHandle.app.inject({
      method: "POST",
      url: `/api/playlists/${created.id}/tracks`,
      payload: { trackIds },
    });
    assert.equal(addRes.statusCode, 200);
    assert.equal(addRes.json<PlaylistDetailResponse>().tracks.length, 2);

    // Reorder tracks (swap)
    const reversed = [...trackIds].reverse();
    const reorderRes = await playlistHandle.app.inject({
      method: "PUT",
      url: `/api/playlists/${created.id}/tracks/reorder`,
      payload: { trackIds: reversed },
    });
    assert.equal(reorderRes.statusCode, 200);
    assert.deepEqual(
      reorderRes.json<PlaylistDetailResponse>().tracks.map((t) => t.id),
      reversed,
    );

    // Export as .m3u8
    const expRes = await playlistHandle.app.inject({
      method: "GET",
      url: `/api/playlists/${created.id}/export.m3u8`,
    });
    assert.equal(expRes.statusCode, 200);
    const m3u8 = expRes.body;
    assert.ok(m3u8.startsWith("#EXTM3U"));
    assert.ok(m3u8.includes("Orbit/TestAlbum/02 - Beta.wav"));

    // Import that exported .m3u8 plus one missing entry
    const impRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: {
        name: "Imported Favorites",
        content: `${m3u8}\n#EXTINF:200,Missing Artist - Ghost Track\nMissing/Ghost.mp3\n`,
      },
    });
    assert.equal(impRes.statusCode, 201);
    const imported = impRes.json<ImportM3u8Response>();
    assert.equal(imported.matchedCount, 2);
    assert.equal(imported.unmatchedEntries.length, 1);
  });

  it("enforces first-run admin setup, session cookie auth, login, and logout when AUTH_ENABLED=true", async () => {
    // 1. Initially needs setup and blocks protected routes
    const status0 = await authHandle.app.inject({ method: "GET", url: "/api/auth/status" });
    assert.equal(status0.statusCode, 200);
    const s0 = status0.json<AuthStatusResponse>();
    assert.equal(s0.authEnabled, true);
    assert.equal(s0.needsSetup, true);
    assert.equal(s0.authenticated, false);

    const blocked = await authHandle.app.inject({ method: "GET", url: "/api/albums" });
    assert.equal(blocked.statusCode, 401);

    // /api/health remains open for Docker healthchecks
    const health = await authHandle.app.inject({ method: "GET", url: "/api/health" });
    assert.equal(health.statusCode, 200);

    // 2. First-run setup creates admin and sets HttpOnly session cookie
    const setupRes = await authHandle.app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { username: "admin", password: "super-secret-password" },
    });
    assert.equal(setupRes.statusCode, 201);
    const setCookie = String(setupRes.headers["set-cookie"] ?? "");
    assert.ok(setCookie.includes("musicorbit_session="));
    assert.ok(setCookie.includes("HttpOnly"));
    const cookiePair = setCookie.split(";")[0]!;

    // Second setup attempt must be rejected with 409
    const dupSetup = await authHandle.app.inject({
      method: "POST",
      url: "/api/auth/setup",
      payload: { username: "hacker", password: "super-secret-password" },
    });
    assert.equal(dupSetup.statusCode, 409);

    // 3. Authenticated request with cookie succeeds
    const allowed = await authHandle.app.inject({
      method: "GET",
      url: "/api/albums",
      headers: { cookie: cookiePair },
    });
    assert.equal(allowed.statusCode, 200);

    // 4. Logout invalidates the session
    const logoutRes = await authHandle.app.inject({
      method: "POST",
      url: "/api/auth/logout",
      headers: { cookie: cookiePair },
    });
    assert.equal(logoutRes.statusCode, 200);

    const afterLogout = await authHandle.app.inject({
      method: "GET",
      url: "/api/albums",
      headers: { cookie: cookiePair },
    });
    assert.equal(afterLogout.statusCode, 401);

    // 5. Wrong password fails, right password logs back in
    const badLogin = await authHandle.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "wrong-password" },
    });
    assert.equal(badLogin.statusCode, 401);

    const goodLogin = await authHandle.app.inject({
      method: "POST",
      url: "/api/auth/login",
      payload: { username: "admin", password: "super-secret-password" },
    });
    assert.equal(goodLogin.statusCode, 200);
    assert.equal(goodLogin.json<AuthStatusResponse>().authenticated, true);
  });

  it("uploads, serves, and resets a custom playlist cover image", async () => {
    const createRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists",
      payload: { name: "Cover Art Test" },
    });
    assert.equal(createRes.statusCode, 201);
    const created = createRes.json<PlaylistSummary>();
    assert.equal(created.coverHash, null);

    // Reject non-image bytes
    const badRes = await playlistHandle.app.inject({
      method: "PUT",
      url: `/api/playlists/${created.id}/cover`,
      headers: { "content-type": "image/png" },
      payload: Buffer.from("not-a-real-image-at-all"),
    });
    assert.equal(badRes.statusCode, 400);

    // Valid minimal PNG header + bytes
    const fakePng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(32, 0x01),
    ]);
    const uploadRes = await playlistHandle.app.inject({
      method: "PUT",
      url: `/api/playlists/${created.id}/cover`,
      headers: { "content-type": "image/png" },
      payload: fakePng,
    });
    assert.equal(uploadRes.statusCode, 200);
    const updated = uploadRes.json<PlaylistSummary>();
    assert.ok(updated.coverHash?.endsWith(".png"));

    // Serve uploaded cover
    const getCover = await playlistHandle.app.inject({
      method: "GET",
      url: `/api/playlists/${created.id}/cover`,
    });
    assert.equal(getCover.statusCode, 200);
    assert.equal(getCover.headers["content-type"], "image/png");
    assert.deepEqual(getCover.rawPayload, fakePng);

    // Reset cover back to null
    const delCover = await playlistHandle.app.inject({
      method: "DELETE",
      url: `/api/playlists/${created.id}/cover`,
    });
    assert.equal(delCover.statusCode, 200);
    assert.equal(delCover.json<PlaylistSummary>().coverHash, null);

    const missingAfterReset = await playlistHandle.app.inject({
      method: "GET",
      url: `/api/playlists/${created.id}/cover`,
    });
    assert.equal(missingAfterReset.statusCode, 404);
  });

  it("auto-syncs playlists to .m3u8 files on disk (create, update, rename, delete) for Navidrome/Symfonium", async () => {
    const syncDir = path.join(tmpRoot, "music", "Playlists");

    // Enable auto-sync via PUT /api/system/playlist-sync
    const enableRes = await playlistHandle.app.inject({
      method: "PUT",
      url: "/api/system/playlist-sync",
      payload: { enabled: true, playlistsDir: syncDir },
    });
    assert.equal(enableRes.statusCode, 200);

    // Create a playlist and add a track -> .m3u8 file written automatically with ../ relative path
    const createRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists",
      payload: { name: "Navidrome Mix" },
    });
    const pl = createRes.json<PlaylistSummary>();
    await playlistHandle.app.inject({
      method: "POST",
      url: `/api/playlists/${pl.id}/tracks`,
      payload: { trackIds: [trackIds[0]!] },
    });

    const m3uPath = path.join(syncDir, "Navidrome Mix.m3u8");
    assert.ok(fs.existsSync(m3uPath), "Synced .m3u8 file should be created automatically");
    const content = fs.readFileSync(m3uPath, "utf8");
    assert.ok(content.includes("#EXTM3U"));
    assert.ok(content.includes("../Orbit/TestAlbum/01 - Alpha.wav"));

    // Rename playlist -> old file deleted, new file created
    await playlistHandle.app.inject({
      method: "PATCH",
      url: `/api/playlists/${pl.id}`,
      payload: { name: "Symfonium Mix" },
    });
    assert.equal(fs.existsSync(m3uPath), false, "Old .m3u8 filename must be removed on rename");
    const renamedPath = path.join(syncDir, "Symfonium Mix.m3u8");
    assert.ok(fs.existsSync(renamedPath));

    // Delete playlist -> synced .m3u8 file removed cleanly
    await playlistHandle.app.inject({
      method: "DELETE",
      url: `/api/playlists/${pl.id}`,
    });
    assert.equal(fs.existsSync(renamedPath), false, "Synced .m3u8 file must be removed on delete");
  });

  it("imports Spotify Playlist1.json (multi-playlist & selective) and YourLibrary.json (Liked Songs)", async () => {
    const spotifyPlaylistsPayload = JSON.stringify({
      playlists: [
        {
          name: "Orbit Picks",
          description: "From Spotify",
          items: [
            {
              track: {
                trackName: "Alpha",
                artistName: "Orbit",
                albumName: "TestAlbum",
                trackUri: "spotify:track:1",
              },
            },
            {
              track: {
                trackName: "Missing Song",
                artistName: "Unknown Band",
                albumName: "Mystery",
                trackUri: "spotify:track:2",
              },
            },
            {
              episode: {
                episodeName: "Random Podcast",
                showName: "Pod",
              },
            },
          ],
        },
        {
          name: "Second Mix",
          items: [
            {
              track: {
                trackName: "Beta",
                artistName: "Orbit",
                albumName: "TestAlbum",
                trackUri: "spotify:track:3",
              },
            },
          ],
        },
      ],
    });

    // Multi-playlist import without specifying a playlist name
    const multiRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: { content: spotifyPlaylistsPayload },
    });
    assert.equal(multiRes.statusCode, 201);
    const multi = multiRes.json<ImportM3u8Response>();
    assert.equal(multi.format, "spotify_playlists");
    assert.equal(multi.importedPlaylists?.length, 2);
    assert.equal(multi.matchedCount, 2);
    assert.equal(multi.missingCount, 1);
    assert.equal(multi.skippedNonMusicCount, 1);
    assert.equal(multi.importedPlaylists![0]!.playlist.name, "Orbit Picks");
    assert.equal(multi.importedPlaylists![0]!.matchedCount, 1);
    assert.equal(multi.importedPlaylists![0]!.missingCount, 1);
    assert.equal(multi.importedPlaylists![1]!.playlist.name, "Second Mix");
    assert.equal(multi.importedPlaylists![1]!.matchedCount, 1);

    // Selective single-playlist import with custom name override
    const selectiveRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: {
        name: "Renamed Second Mix",
        content: spotifyPlaylistsPayload,
        selectedIndices: [1],
      },
    });
    assert.equal(selectiveRes.statusCode, 201);
    const selective = selectiveRes.json<ImportM3u8Response>();
    assert.equal(selective.importedPlaylists?.length, 1);
    assert.equal(selective.playlist.name, "Renamed Second Mix");
    assert.equal(selective.matchedCount, 1);

    // Spotify YourLibrary.json -> defaults to "Liked Songs"
    const libraryPayload = JSON.stringify({
      tracks: [
        { artist: "Orbit", album: "TestAlbum", track: "\u200eAlpha", uri: "spotify:track:1" },
        { artist: "Ghost", album: "None", track: "Phantom", uri: "spotify:track:99" },
      ],
      albums: [],
    });
    const libRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: { content: libraryPayload },
    });
    assert.equal(libRes.statusCode, 201);
    const lib = libRes.json<ImportM3u8Response>();
    assert.equal(lib.format, "spotify_library");
    assert.equal(lib.playlist.name, "Liked Songs");
    assert.equal(lib.matchedCount, 1);
    assert.equal(lib.missingCount, 1);

    // StreamingHistory_music_0.json uploaded to playlists endpoint returns helpful 400
    const badHistoryRes = await playlistHandle.app.inject({
      method: "POST",
      url: "/api/playlists/import",
      payload: {
        content: JSON.stringify([
          { endTime: "2026-10-01 12:00", artistName: "Orbit", trackName: "Alpha", msPlayed: 60000 },
        ]),
      },
    });
    assert.equal(badHistoryRes.statusCode, 400);
    assert.ok(badHistoryRes.json<{ error: string }>().error.includes("Recaps"));
  });
});
