import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  cleanImportText,
  detectPlaylistImportFormat,
  normalizeForMatching,
  parseSpotifyLibraryJson,
  parseSpotifyPlaylistsJson,
} from "./playlistImport.js";

describe("Spotify JSON playlist & library import parsers", () => {
  it("strips invisible Unicode directional marks from text and normalized match strings", () => {
    assert.equal(cleanImportText("\u200eread \u200ereceipts"), "read receipts");
    assert.equal(normalizeForMatching("\u200eread \u200ereceipts"), "read receipts");
  });

  it("auto-detects spotify_playlists, spotify_library, csv, and m3u8 formats", () => {
    assert.equal(
      detectPlaylistImportFormat(JSON.stringify({ playlists: [] })),
      "spotify_playlists",
    );
    assert.equal(
      detectPlaylistImportFormat(JSON.stringify({ tracks: [] })),
      "spotify_library",
    );
    assert.equal(
      detectPlaylistImportFormat("Track Name,Artist Name(s),Album Name\nAlpha,Orbit,Test"),
      "csv",
    );
    assert.equal(
      detectPlaylistImportFormat("#EXTM3U\n#EXTINF:180,Orbit - Alpha\nOrbit/Alpha.flac"),
      "m3u8",
    );
  });

  it("parses Spotify Playlist1.json with multiple playlists, localTrack URIs, and skips episodes", () => {
    const raw = JSON.stringify({
      playlists: [
        {
          name: "Favorites of the moment",
          lastModifiedDate: "2026-11-11",
          description: null,
          items: [
            {
              track: {
                trackName: "Heathens",
                artistName: "Twenty One Pilots",
                albumName: "Heathens",
                trackUri: "spotify:track:6i0V12jOa3mr6uu4WYhUBr",
              },
              episode: null,
              localTrack: null,
              addedDate: "2021-08-22",
            },
            {
              track: null,
              episode: {
                episodeName: "Podcast Ep 1",
                showName: "Some Show",
                episodeUri: "spotify:episode:123",
              },
              localTrack: null,
              addedDate: "2021-08-23",
            },
            {
              track: null,
              episode: null,
              localTrack: {
                uri: "spotify:local:Local+Artist:Demo+EP:Secret+Track:180",
              },
              addedDate: "2021-08-24",
            },
          ],
        },
        {
          name: "<3",
          description: "All-time favorites",
          items: [
            {
              track: {
                trackName: "Love",
                artistName: "Lana Del Rey",
                albumName: "Lust For Life",
                trackUri: "spotify:track:4xyNG8vZR3g8FnphVkbjRo",
              },
              addedDate: "2018-01-30",
            },
          ],
        },
      ],
    });

    const parsed = parseSpotifyPlaylistsJson(raw);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.playlists.length, 2);

    const first = parsed.playlists[0]!;
    assert.equal(first.name, "Favorites of the moment");
    assert.equal(first.description, null);
    assert.equal(first.skippedNonMusicCount, 1);
    assert.equal(first.entries.length, 2);
    assert.deepEqual(first.entries[0], {
      title: "Heathens",
      artist: "Twenty One Pilots",
      album: "Heathens",
      rawLabel: "Twenty One Pilots - Heathens",
    });
    assert.deepEqual(first.entries[1], {
      title: "Secret Track",
      artist: "Local Artist",
      album: "Demo EP",
      rawLabel: "Local Artist - Secret Track",
    });

    const second = parsed.playlists[1]!;
    assert.equal(second.name, "<3");
    assert.equal(second.description, "All-time favorites");
    assert.equal(second.entries.length, 1);
  });

  it("parses Spotify YourLibrary.json saved tracks cleanly", () => {
    const raw = JSON.stringify({
      tracks: [
        {
          artist: "maxime.",
          album: "\u200ecerulean",
          track: "\u200eread \u200ereceipts",
          uri: "spotify:track:7Dns18U7MppwJ9R0o6JFdC",
        },
        {
          artist: "Edwin Starr",
          album: "War And Peace",
          track: "War",
          uri: "spotify:track:4ZEEcEMGjkWOfZNBcIB9yE",
        },
      ],
      albums: [{ artist: "The Neighbourhood", album: "Hard To Imagine" }],
      shows: [{ name: "Some Show" }],
    });

    const parsed = parseSpotifyLibraryJson(raw);
    assert.equal(parsed.error, undefined);
    assert.equal(parsed.entries.length, 2);
    assert.deepEqual(parsed.entries[0], {
      title: "read receipts",
      artist: "maxime.",
      album: "cerulean",
      rawLabel: "maxime. - read receipts",
    });
  });

  it("guides users to Recaps -> Import History if they upload StreamingHistory_music_0.json", () => {
    const historyJson = JSON.stringify([
      {
        endTime: "2026-10-01 12:00",
        artistName: "Orbit",
        trackName: "Alpha",
        msPlayed: 180000,
      },
    ]);

    const plRes = parseSpotifyPlaylistsJson(historyJson);
    assert.ok(plRes.error?.includes("Recaps"));

    const libRes = parseSpotifyLibraryJson(historyJson);
    assert.ok(libRes.error?.includes("Recaps"));
  });
});
