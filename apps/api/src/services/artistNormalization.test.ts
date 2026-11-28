import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type {
  ArtistDetailResponse,
  ArtistSummary,
  ImportsListResponse,
  TrackSummary,
} from "@musicorbit/shared";
import { buildServer, type ServerHandle } from "../server.js";
import {
  extractPrimaryArtistName,
  findMatchingLibraryArtists,
  isAmbiguousArtistCredit,
  trackCreditsArtist,
} from "./artistNormalization.js";
import { parseAudioMetadata, resolveAudioContentType } from "./audioMetadata.js";
import { MetadataLookupService } from "./metadataLookup.js";
import { writeAudioTags } from "./tagWriter.js";

function createTestWavBuffer(durationSeconds = 0.25, sampleRate = 8000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const numSamples = Math.floor(durationSeconds * sampleRate);
  const dataSize = numSamples * numChannels * (bitsPerSample / 8);
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0);
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8);
  buffer.write("fmt ", 12);
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(numChannels, 22);
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * numChannels * (bitsPerSample / 8), 28);
  buffer.writeUInt16LE(numChannels * (bitsPerSample / 8), 32);
  buffer.writeUInt16LE(bitsPerSample, 34);
  buffer.write("data", 36);
  buffer.writeUInt32LE(dataSize, 40);
  return buffer;
}

describe("Audio Magic-Byte Parser, Artist Normalization & Missing Album Artist Review", () => {
  let tmpRoot: string;
  let musicDir: string;
  let downloadsDir: string;
  let handle: ServerHandle;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "musicorbit-artist-norm-"));
    musicDir = path.join(tmpRoot, "music");
    downloadsDir = path.join(tmpRoot, "downloads");
    const dataDir = path.join(tmpRoot, "data");
    fs.mkdirSync(musicDir, { recursive: true });
    fs.mkdirSync(downloadsDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("api.deezer.com/search")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 9901,
                title: "It Ain't Me",
                track_position: 1,
                disk_number: 1,
                artist: { id: 1, name: "Kygo & Selena Gomez" },
                album: {
                  id: 2,
                  title: "Stargazing",
                  cover_xl: "https://e-cdns-images.dzcdn.net/images/cover/abc/1000x1000.jpg",
                },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.includes("musicbrainz.org/ws/2/release")) {
        return new Response(JSON.stringify({ releases: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    handle = await buildServer(
      {
        port: 0,
        host: "127.0.0.1",
        logLevel: "silent",
        musicDir,
        dataDir,
        downloadsDir,
        autoImportThreshold: 85,
        dbPath: path.join(dataDir, "musicorbit.db"),
        coversDir: path.join(dataDir, "covers"),
        artistImagesDir: path.join(dataDir, "artist-images"),
        fetchArtistImages: false,
        authEnabled: false,
        webDistDir: null,
        slskdUrl: null,
        slskdApiKey: null,
        version: "0.1.0",
      },
      { fetchImpl: mockFetch, musicBrainzRateLimitMs: 0 },
    );
  });

  after(async () => {
    await handle.app.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("extracts primary artists cleanly while sparing real band/duo names", () => {
    assert.equal(extractPrimaryArtistName("Lil Nas X feat. Billy Ray Cyrus"), "Lil Nas X");
    assert.equal(extractPrimaryArtistName("Daft Punk (ft. Pharrell Williams)"), "Daft Punk");
    assert.equal(
      extractPrimaryArtistName("Lucian, Fallow, Blest Jones", ["Lucian", "Fallow", "Blest Jones"]),
      "Lucian",
    );
    assert.equal(extractPrimaryArtistName("Artist A; Artist B"), "Artist A");
    assert.equal(extractPrimaryArtistName("AC/DC"), "AC/DC");
    assert.equal(extractPrimaryArtistName("Macklemore & Ryan Lewis"), "Macklemore & Ryan Lewis");
    assert.equal(extractPrimaryArtistName("Tyler, The Creator"), "Tyler, The Creator");

    assert.equal(isAmbiguousArtistCredit("Kygo & Selena Gomez"), true);
    assert.equal(isAmbiguousArtistCredit("Lil Nas X feat. Billy Ray Cyrus"), true);
    assert.equal(isAmbiguousArtistCredit("Lucian, Fallow, Blest Jones"), true);
    assert.equal(isAmbiguousArtistCredit("Tyler, The Creator"), false);
    assert.equal(isAmbiguousArtistCredit("Lady Gaga"), false);
  });

  it("matches existing library artists across casing, primary artist, collaborators, and prefixes", () => {
    const library = [
      { id: 1, name: "Lady Gaga", trackCount: 20 },
      { id: 2, name: "Lil Nas X", trackCount: 8 },
      { id: 3, name: "Kygo", trackCount: 12 },
      { id: 4, name: "Selena Gomez", trackCount: 6 },
      { id: 5, name: "League of Legends", trackCount: 5 },
    ];

    const gagaMatches = findMatchingLibraryArtists("Lady GaGa", library);
    assert.equal(gagaMatches[0]?.name, "Lady Gaga");

    const lilMatches = findMatchingLibraryArtists("Lil Nas X feat. Billy Ray Cyrus", library);
    assert.equal(lilMatches[0]?.name, "Lil Nas X");

    const collabMatches = findMatchingLibraryArtists("Kygo & Selena Gomez", library);
    assert.deepEqual(
      collabMatches.map((m) => m.name),
      ["Kygo", "Selena Gomez"],
    );

    const lolMatches = findMatchingLibraryArtists("League of Legends Music", library);
    assert.equal(lolMatches[0]?.name, "League of Legends");
  });

  it("parses mislabeled audio files via magic-byte fallback and serves codec-aware Content-Type", async () => {
    // Write a valid WAV audio buffer with a wrong `.flac` extension!
    const mislabeledPath = path.join(musicDir, "mislabeled-track.flac");
    fs.writeFileSync(mislabeledPath, createTestWavBuffer());

    const meta = await parseAudioMetadata(mislabeledPath, { duration: true });
    assert.ok(meta.format.container?.toUpperCase().includes("WAVE"));
    assert.equal(resolveAudioContentType(mislabeledPath, meta.format.codec), "audio/wav");

    // Corrupted non-audio file starting with MP4 box size bytes should produce a clear error
    const corruptPath = path.join(tmpRoot, "corrupt.flac");
    fs.writeFileSync(corruptPath, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x00, 0x00, 0x00, 0x00]));
    await assert.rejects(
      () => parseAudioMetadata(corruptPath, { duration: true }),
      /Corrupted or unrecognized audio header/,
    );

    // Scanner should index the mislabeled `.flac` cleanly and stream it with `audio/wav`
    const scanRes = await handle.scanner.runScan({ force: true });
    assert.equal(scanRes.errors.length, 0);

    const tracksRes = await handle.app.inject({ method: "GET", url: "/api/tracks" });
    const allTracks = tracksRes.json<TrackSummary[]>();
    const mislabeledTrack = allTracks.find((t) => t.title === "mislabeled-track");
    assert.ok(mislabeledTrack, "Expected mislabeled .flac track to be indexed");

    const streamRes = await handle.app.inject({
      method: "GET",
      url: `/api/tracks/${mislabeledTrack.id}/stream`,
    });
    assert.equal(streamRes.statusCode, 200);
    assert.equal(streamRes.headers["content-type"], "audio/wav");

    // Metadata GET and PUT should ALSO succeed on the mislabeled .flac via TagLib magic-byte fallback!
    const getMetaRes = await handle.app.inject({
      method: "GET",
      url: `/api/tracks/${mislabeledTrack.id}/metadata`,
    });
    assert.equal(getMetaRes.statusCode, 200);
    const currentMeta = getMetaRes.json<{ tags: Record<string, unknown> }>();

    const putMetaRes = await handle.app.inject({
      method: "PUT",
      url: `/api/tracks/${mislabeledTrack.id}/metadata`,
      payload: {
        ...currentMeta.tags,
        title: "Era Um Garoto",
        artists: "Engenheiros do Hawaii",
        albumArtist: "Engenheiros do Hawaii",
        album: "Acústico MTV",
      },
    });
    assert.equal(putMetaRes.statusCode, 200);
    const updatedMeta = putMetaRes.json<{ tags: { title: string; albumArtist: string } }>();
    assert.equal(updatedMeta.tags.title, "Era Um Garoto");
    assert.equal(updatedMeta.tags.albumArtist, "Engenheiros do Hawaii");
  });

  it("merges case-only duplicate artists and groups featured singles under primary artist on scan", async () => {
    const gaga1 = path.join(musicDir, "gaga-1.wav");
    const gaga2 = path.join(musicDir, "gaga-2.wav");
    const lilNas = path.join(musicDir, "old-town-road.wav");
    fs.writeFileSync(gaga1, createTestWavBuffer());
    fs.writeFileSync(gaga2, createTestWavBuffer());
    fs.writeFileSync(lilNas, createTestWavBuffer());

    await writeAudioTags(gaga1, {
      title: "Poker Face",
      artist: "Lady Gaga",
      albumArtist: "Lady Gaga",
      album: "The Fame",
      trackNumber: 4,
      discNumber: 1,
      year: 2008,
      genre: "Pop",
      lyrics: "",
    });
    await writeAudioTags(gaga2, {
      title: "Bad Romance",
      artist: "Lady GaGa",
      albumArtist: "Lady GaGa",
      album: "The Fame Monster",
      trackNumber: 1,
      discNumber: 1,
      year: 2009,
      genre: "Pop",
      lyrics: "",
    });
    // Track with NO albumArtist and a `feat.` artist credit
    await writeAudioTags(lilNas, {
      title: "Old Town Road",
      artist: "Lil Nas X feat. Billy Ray Cyrus",
      albumArtist: "",
      album: "7 EP",
      trackNumber: 1,
      discNumber: 1,
      year: 2019,
      genre: "Pop",
      lyrics: "",
    });

    await handle.scanner.runScan({ force: true });

    const artistsRes = await handle.app.inject({ method: "GET", url: "/api/artists" });
    const allArtists = artistsRes.json<ArtistSummary[]>();
    const gagaArtists = allArtists.filter((a) => a.name.toLowerCase() === "lady gaga");
    assert.equal(gagaArtists.length, 1, "Expected Lady Gaga and Lady GaGa to merge into one artist");

    // Album for Old Town Road should be under "Lil Nas X", not "Lil Nas X feat. Billy Ray Cyrus"
    const albumsRes = await handle.app.inject({ method: "GET", url: "/api/albums" });
    const allAlbums = albumsRes.json<Array<{ title: string; artistName: string }>>();
    const ep = allAlbums.find((al) => al.title === "7 EP");
    assert.equal(ep?.artistName, "Lil Nas X");
  });

  it("flags imports missing Album Artist in Review Queue with suggested existing library artists", async () => {
    // Ensure Kygo exists in library
    const kygoFile = path.join(musicDir, "kygo-firestone.wav");
    fs.writeFileSync(kygoFile, createTestWavBuffer());
    await writeAudioTags(kygoFile, {
      title: "Firestone",
      artist: "Kygo",
      albumArtist: "Kygo",
      album: "Cloud Nine",
      trackNumber: 3,
      discNumber: 1,
      year: 2016,
      genre: "Electronic",
      lyrics: "",
    });
    await handle.scanner.runScan();

    // Drop a single track into downloadsDir with NO albumArtist and collaboration artist
    const incomingCollab = path.join(downloadsDir, "kygo-selena.wav");
    fs.writeFileSync(incomingCollab, createTestWavBuffer());
    await writeAudioTags(incomingCollab, {
      title: "It Ain't Me",
      artist: "Kygo & Selena Gomez",
      albumArtist: "",
      album: "Stargazing",
      trackNumber: 1,
      discNumber: 1,
      year: 2017,
      genre: "Electronic",
      lyrics: "",
    });

    const scanRes = await handle.app.inject({ method: "POST", url: "/api/imports/scan" });
    assert.equal(scanRes.statusCode, 200);

    const listRes = await handle.app.inject({
      method: "GET",
      url: "/api/imports?status=needs_review",
    });
    assert.equal(listRes.statusCode, 200);
    const list = listRes.json<ImportsListResponse>();
    const flagged = list.items.find((i) => i.folderName === "kygo-selena.wav");
    assert.ok(flagged, "Expected single missing ALBUMARTIST to be held in Review Queue");
    assert.equal(flagged.missingAlbumArtist, true);
    assert.equal(flagged.reviewReason, "missing_album_artist");
    assert.ok(
      flagged.suggestedLibraryArtists?.some((m) => m.name === "Kygo"),
      "Expected Kygo to be suggested as an existing library artist match",
    );
  });

  it("populates Appears On tracks for collaborated/featured artists and resolves album primary artist in lookups", async () => {
    // Unit checks on trackCreditsArtist
    assert.equal(trackCreditsArtist("Selena Gomez", "Kygo & Selena Gomez", "It Ain't Me"), true);
    assert.equal(trackCreditsArtist("Billy Ray Cyrus", "Lil Nas X feat. Billy Ray Cyrus", "Old Town Road"), true);
    assert.equal(trackCreditsArtist("Vassy", "David Guetta", "Bad (Feat. Vassy)"), true);
    assert.equal(trackCreditsArtist("Al", "Calvin Harris", "Summer"), false);

    // Add Selena Gomez's own track + a Kygo album track credited to "Kygo & Selena Gomez"
    const selenaTrack = path.join(musicDir, "selena-rare.wav");
    const collabTrack = path.join(musicDir, "kygo-it-aint-me.wav");
    fs.writeFileSync(selenaTrack, createTestWavBuffer());
    fs.writeFileSync(collabTrack, createTestWavBuffer());

    await writeAudioTags(selenaTrack, {
      title: "Rare",
      artist: "Selena Gomez",
      albumArtist: "Selena Gomez",
      album: "Rare",
      trackNumber: 1,
      discNumber: 1,
      year: 2020,
      genre: "Pop",
      lyrics: "",
    });
    await writeAudioTags(collabTrack, {
      title: "It Ain't Me",
      artist: "Kygo & Selena Gomez",
      albumArtist: "Kygo",
      album: "Stargazing",
      trackNumber: 1,
      discNumber: 1,
      year: 2017,
      genre: "Electronic",
      lyrics: "",
    });
    await handle.scanner.runScan();

    const artistsRes = await handle.app.inject({ method: "GET", url: "/api/artists" });
    const allArtists = artistsRes.json<ArtistSummary[]>();
    const selena = allArtists.find((a) => a.name === "Selena Gomez");
    const kygo = allArtists.find((a) => a.name === "Kygo");
    assert.ok(selena && kygo);

    const selenaDetailRes = await handle.app.inject({
      method: "GET",
      url: `/api/artists/${selena.id}`,
    });
    assert.equal(selenaDetailRes.statusCode, 200);
    const selenaDetail = selenaDetailRes.json<ArtistDetailResponse>();
    assert.ok(
      selenaDetail.appearsOnTracks?.some((t) => t.title === "It Ain't Me"),
      "Expected It Ain't Me to appear in Selena Gomez's Appears On shelf",
    );
    assert.ok(
      !selenaDetail.tracks.some((t) => t.title === "It Ain't Me"),
      "Expected It Ain't Me not to duplicate in Selena Gomez's primary tracks",
    );

    const kygoDetailRes = await handle.app.inject({
      method: "GET",
      url: `/api/artists/${kygo.id}`,
    });
    const kygoDetail = kygoDetailRes.json<ArtistDetailResponse>();
    assert.ok(kygoDetail.tracks.some((t) => t.title === "It Ain't Me"));
    assert.ok(!kygoDetail.appearsOnTracks?.some((t) => t.title === "It Ain't Me"));

    // Verify MetadataLookupService prefers non-compilation album primary artist on Deezer & MusicBrainz
    const lookupService = new MetadataLookupService({
      mbRateLimitMs: 0,
      fetchImpl: async (input) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("api.deezer.com/search/track")) {
          return new Response(JSON.stringify({ data: [{ id: 101 }] }), { status: 200 });
        }
        if (url.includes("api.deezer.com/track/101")) {
          return new Response(
            JSON.stringify({
              id: 101,
              title: "It Ain't Me",
              artist: { name: "Kygo & Selena Gomez" },
              album: { id: 202, title: "Stargazing" },
            }),
            { status: 200 },
          );
        }
        if (url.includes("api.deezer.com/album/202")) {
          return new Response(
            JSON.stringify({
              id: 202,
              title: "Stargazing",
              artist: { name: "Kygo" },
              release_date: "2017-09-22",
            }),
            { status: 200 },
          );
        }
        if (url.includes("musicbrainz.org/ws/2/recording")) {
          return new Response(
            JSON.stringify({
              recordings: [
                {
                  id: "rec-1",
                  title: "Old Town Road",
                  "artist-credit": [
                    { name: "Lil Nas X", joinphrase: " feat. ", artist: { id: "a1", name: "Lil Nas X" } },
                    { name: "Billy Ray Cyrus", artist: { id: "a2", name: "Billy Ray Cyrus" } },
                  ],
                  releases: [
                    {
                      id: "rel-comp",
                      title: "NOW Hits 2019",
                      status: "Official",
                      date: "2019-08-01",
                      "artist-credit": [{ name: "Various Artists" }],
                    },
                    {
                      id: "rel-ep",
                      title: "7 EP",
                      status: "Official",
                      date: "2019-06-21",
                      "artist-credit": [{ name: "Lil Nas X", artist: { id: "a1", name: "Lil Nas X" } }],
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("Not found", { status: 404 });
      },
    });

    const dzResults = await lookupService.lookup({
      provider: "deezer",
      title: "It Ain't Me",
      artist: "Kygo",
    });
    assert.equal(dzResults[0]?.fields.artists, "Kygo & Selena Gomez");
    assert.equal(dzResults[0]?.fields.albumArtist, "Kygo");

    const mbResults = await lookupService.lookup({
      provider: "musicbrainz",
      title: "Old Town Road",
      artist: "Lil Nas X",
    });
    assert.equal(mbResults[0]?.fields.artists, "Lil Nas X feat. Billy Ray Cyrus");
    assert.equal(mbResults[0]?.fields.albumArtist, "Lil Nas X");
    assert.equal(mbResults[0]?.fields.album, "7 EP");
  });
});
