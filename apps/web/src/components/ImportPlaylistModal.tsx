import { useRef, useState } from "react";
import {
  AlertTriangle,
  CheckSquare,
  ExternalLink,
  FileJson,
  FileSpreadsheet,
  FileText,
  Info,
  Loader2,
  Square,
  Upload,
  X,
} from "lucide-react";
import type { ImportM3u8Response, PlaylistImportFormat } from "@musicorbit/shared";
import { importPlaylistFile } from "../api/client";
import { useModalAccessibility } from "../hooks/useModalAccessibility";

interface ImportPlaylistModalProps {
  onClose: () => void;
  onImported: (result: ImportM3u8Response) => void;
}

interface PreviewPlaylistItem {
  index: number;
  name: string;
  trackCount: number;
  skippedCount: number;
}

function formatLabel(format: PlaylistImportFormat | null): string {
  switch (format) {
    case "csv":
      return "CSV";
    case "m3u8":
      return "M3U8";
    case "spotify_playlists":
      return "Spotify Playlists JSON";
    case "spotify_library":
      return "Spotify Liked Songs JSON";
    default:
      return "";
  }
}

export function ImportPlaylistModal({ onClose, onImported }: ImportPlaylistModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [playlistName, setPlaylistName] = useState("");
  const [fileName, setFileName] = useState<string | null>(null);
  const [format, setFormat] = useState<PlaylistImportFormat | null>(null);
  const [content, setContent] = useState<string>("");
  const [previewPlaylists, setPreviewPlaylists] = useState<PreviewPlaylistItem[]>([]);
  const [selectedIndices, setSelectedIndices] = useState<Set<number>>(new Set());
  const [libraryTrackCount, setLibraryTrackCount] = useState<number | null>(null);
  const [dragging, setDragging] = useState(false);
  const [importing, setImporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useModalAccessibility(dialogRef, onClose);

  const resetParsedState = () => {
    setFileName(null);
    setFormat(null);
    setContent("");
    setPreviewPlaylists([]);
    setSelectedIndices(new Set());
    setLibraryTrackCount(null);
  };

  const handleFileSelected = async (file: File | null) => {
    if (!file) return;
    setError(null);
    setPreviewPlaylists([]);
    setSelectedIndices(new Set());
    setLibraryTrackCount(null);

    const lower = file.name.toLowerCase();
    const text = await file.text();
    const trimmed = text.replace(/^\uFEFF/, "").trimStart();

    if (lower.endsWith(".json") || trimmed.startsWith("{") || trimmed.startsWith("[")) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        resetParsedState();
        setError("That JSON file could not be parsed. Please select an unmodified Spotify export.");
        return;
      }

      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        typeof parsed[0] === "object" &&
        parsed[0] !== null &&
        (("endTime" in parsed[0] && "msPlayed" in parsed[0]) ||
          ("ts" in parsed[0] && ("ms_played" in parsed[0] || "master_metadata_track_name" in parsed[0])))
      ) {
        resetParsedState();
        setError(
          "That looks like a Spotify listening history file — upload it under Recaps → Import History instead.",
        );
        return;
      }

      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;

        if (Array.isArray(obj.playlists)) {
          const previews: PreviewPlaylistItem[] = [];
          obj.playlists.forEach((rawPl, idx) => {
            if (!rawPl || typeof rawPl !== "object") return;
            const pl = rawPl as Record<string, unknown>;
            const rawName = typeof pl.name === "string" ? pl.name.trim() : "";
            const items = Array.isArray(pl.items) ? pl.items : [];
            let trackCount = 0;
            let skippedCount = 0;
            for (const rawItem of items) {
              if (!rawItem || typeof rawItem !== "object") {
                skippedCount += 1;
                continue;
              }
              const item = rawItem as Record<string, unknown>;
              const hasTrack =
                (item.track && typeof item.track === "object") ||
                (item.localTrack && typeof item.localTrack === "object");
              if (hasTrack) {
                trackCount += 1;
              } else {
                skippedCount += 1;
              }
            }
            previews.push({
              index: idx,
              name: rawName || `Spotify Playlist ${idx + 1}`,
              trackCount,
              skippedCount,
            });
          });

          const selectable = previews.filter((p) => p.trackCount > 0);
          if (selectable.length === 0) {
            resetParsedState();
            setError("None of the playlists in that file contain music tracks.");
            return;
          }

          setFileName(file.name);
          setFormat("spotify_playlists");
          setContent(text);
          setPreviewPlaylists(previews);
          setSelectedIndices(new Set(selectable.map((p) => p.index)));
          setPlaylistName(selectable.length === 1 ? selectable[0]!.name : "");
          return;
        }

        if (Array.isArray(obj.tracks)) {
          const count = obj.tracks.filter(
            (t) => t && typeof t === "object" && typeof (t as Record<string, unknown>).track === "string",
          ).length;
          if (count === 0) {
            resetParsedState();
            setError("YourLibrary.json does not contain any saved tracks to import.");
            return;
          }
          setFileName(file.name);
          setFormat("spotify_library");
          setContent(text);
          setLibraryTrackCount(count);
          setPlaylistName("Liked Songs");
          return;
        }
      }

      resetParsedState();
      setError(
        "Unrecognized Spotify JSON file. Upload Playlist1.json (your playlists) or YourLibrary.json (your Liked Songs).",
      );
      return;
    }

    const detected: PlaylistImportFormat = lower.endsWith(".csv") ? "csv" : "m3u8";
    const cleanedName = file.name.replace(/\.(m3u8|m3u|csv)$/i, "").replace(/_/g, " ").trim();

    setFileName(file.name);
    setFormat(detected);
    setContent(text);
    setPlaylistName(cleanedName || "Imported Playlist");
  };

  const togglePlaylistIndex = (index: number) => {
    setSelectedIndices((prev) => {
      const next = new Set(prev);
      if (next.has(index)) {
        next.delete(index);
      } else {
        next.add(index);
      }
      return next;
    });
  };

  const selectablePlaylists = previewPlaylists.filter((p) => p.trackCount > 0);
  const isMultiSpotify = format === "spotify_playlists" && previewPlaylists.length > 0;
  const showNameField = !isMultiSpotify || selectedIndices.size === 1;

  const canSubmit = (() => {
    if (importing || !content.trim()) return false;
    if (isMultiSpotify) {
      return selectedIndices.size > 0;
    }
    return playlistName.trim().length > 0;
  })();

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;
    setImporting(true);
    setError(null);
    try {
      const indices = isMultiSpotify ? Array.from(selectedIndices).sort((a, b) => a - b) : undefined;
      const customName = showNameField ? playlistName.trim() || undefined : undefined;
      const res = await importPlaylistFile(customName, content, format ?? undefined, indices);
      onImported(res);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to import playlist");
    } finally {
      setImporting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/75 p-4 backdrop-blur-sm"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Import Playlist"
        tabIndex={-1}
        className="flex max-h-[90vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-zinc-800 bg-zinc-900 shadow-2xl focus:outline-none"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <Upload className="h-5 w-5 text-amber-400" />
            <div>
              <h3 className="text-sm font-semibold text-zinc-50">Import Playlist</h3>
              <p className="text-xs text-zinc-400">
                Upload Spotify <code className="text-zinc-300">.json</code>,{" "}
                <code className="text-zinc-300">.csv</code>, or{" "}
                <code className="text-zinc-300">.m3u8</code> files.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close import modal"
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 overflow-y-auto p-5">
          {/* Spotify / Exportify tip */}
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 p-3.5 text-xs text-emerald-100">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <div className="space-y-1">
              <p className="font-medium text-emerald-200">Importing from Spotify?</p>
              <p className="leading-relaxed text-emerald-100/85">
                Upload <code className="text-emerald-200">Playlist1.json</code> (all playlists at
                once) or <code className="text-emerald-200">YourLibrary.json</code> (Liked Songs)
                straight from your Spotify Account Data export — or use{" "}
                <a
                  href="https://exportify.net"
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-0.5 font-medium text-emerald-300 underline decoration-emerald-400/50 underline-offset-2 hover:text-emerald-200"
                >
                  exportify.net
                  <ExternalLink className="h-3 w-3" />
                </a>{" "}
                for <code>.csv</code> exports. Songs not in your library yet will be listed so you
                can search &amp; download them on Soulseek.
              </p>
            </div>
          </div>

          {/* File drop / select zone */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragging(false);
              const file = e.dataTransfer.files?.[0] ?? null;
              if (file) void handleFileSelected(file);
            }}
          >
            <input
              ref={fileInputRef}
              type="file"
              accept=".m3u8,.m3u,.csv,.json,text/csv,audio/x-mpegurl,application/json"
              onChange={(e) => {
                void handleFileSelected(e.target.files?.[0] ?? null);
                e.target.value = "";
              }}
              className="hidden"
            />

            <button
              type="button"
              data-autofocus
              onClick={() => fileInputRef.current?.click()}
              className={`flex w-full flex-col items-center justify-center rounded-xl border border-dashed px-4 py-6 text-center transition ${
                dragging
                  ? "border-amber-400 bg-amber-500/10"
                  : "border-zinc-700 bg-zinc-950/60 hover:border-amber-500/60 hover:bg-zinc-950"
              }`}
            >
              {fileName ? (
                <>
                  {format === "spotify_playlists" || format === "spotify_library" ? (
                    <FileJson className="h-8 w-8 text-emerald-400" />
                  ) : format === "csv" ? (
                    <FileSpreadsheet className="h-8 w-8 text-emerald-400" />
                  ) : (
                    <FileText className="h-8 w-8 text-amber-400" />
                  )}
                  <p className="mt-2 text-sm font-medium text-zinc-100">{fileName}</p>
                  <p className="mt-0.5 text-xs text-zinc-400">
                    Detected:{" "}
                    <span className="font-semibold text-amber-300">{formatLabel(format)}</span>
                    {libraryTrackCount !== null && (
                      <span className="text-zinc-300"> · {libraryTrackCount} saved tracks</span>
                    )}{" "}
                    · Click to pick a different file
                  </p>
                </>
              ) : (
                <>
                  <Upload className="h-7 w-7 text-zinc-400" />
                  <p className="mt-2 text-sm font-medium text-zinc-200">
                    Drop or choose a <code>.json</code>, <code>.csv</code>, or <code>.m3u8</code>{" "}
                    file
                  </p>
                  <p className="mt-0.5 text-xs text-zinc-500">
                    Supports Spotify Playlist1.json, YourLibrary.json, Exportify CSV, and #EXTM3U
                  </p>
                </>
              )}
            </button>
          </div>

          {/* Multi-playlist picker for Spotify Playlist1.json */}
          {isMultiSpotify && (
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-zinc-300">
                  Playlists in file ({selectedIndices.size} of {selectablePlaylists.length}{" "}
                  selected)
                </span>
                {selectablePlaylists.length > 1 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (selectedIndices.size === selectablePlaylists.length) {
                        setSelectedIndices(new Set());
                      } else {
                        setSelectedIndices(new Set(selectablePlaylists.map((p) => p.index)));
                      }
                    }}
                    className="text-amber-400 hover:text-amber-300"
                  >
                    {selectedIndices.size === selectablePlaylists.length
                      ? "Deselect all"
                      : "Select all"}
                  </button>
                )}
              </div>

              <div className="max-h-48 space-y-1.5 overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-950/70 p-2">
                {previewPlaylists.map((pl) => {
                  const disabled = pl.trackCount === 0;
                  const checked = selectedIndices.has(pl.index);
                  return (
                    <button
                      key={pl.index}
                      type="button"
                      disabled={disabled}
                      onClick={() => togglePlaylistIndex(pl.index)}
                      className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-xs transition ${
                        disabled
                          ? "cursor-not-allowed opacity-45"
                          : checked
                            ? "bg-amber-500/10 text-zinc-100 ring-1 ring-amber-500/30"
                            : "text-zinc-300 hover:bg-zinc-900"
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {checked ? (
                          <CheckSquare className="h-4 w-4 shrink-0 text-amber-400" />
                        ) : (
                          <Square className="h-4 w-4 shrink-0 text-zinc-500" />
                        )}
                        <span className="truncate font-medium">{pl.name}</span>
                      </span>
                      <span className="shrink-0 text-[11px] text-zinc-400">
                        {pl.trackCount} {pl.trackCount === 1 ? "track" : "tracks"}
                        {pl.skippedCount > 0 && ` · ${pl.skippedCount} non-music skipped`}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Playlist name (single-playlist imports) */}
          {showNameField && (
            <label className="block space-y-1.5">
              <span className="text-xs font-medium text-zinc-300">
                Playlist Name{isMultiSpotify ? " (optional override)" : ""}
              </span>
              <input
                type="text"
                required={!isMultiSpotify}
                value={playlistName}
                onChange={(e) => setPlaylistName(e.target.value)}
                placeholder={
                  isMultiSpotify
                    ? previewPlaylists.find((p) => selectedIndices.has(p.index))?.name ??
                      "Spotify Playlist"
                    : "e.g. Road Trip Favorites"
                }
                className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:border-amber-500/60 focus:outline-none"
              />
            </label>
          )}

          {error && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span>{error}</span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-800 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-zinc-300 hover:bg-zinc-800"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-45"
            >
              {importing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Upload className="h-3.5 w-3.5" />
              )}
              {importing
                ? "Importing…"
                : isMultiSpotify && selectedIndices.size > 1
                  ? `Import ${selectedIndices.size} Playlists`
                  : "Import Playlist"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
