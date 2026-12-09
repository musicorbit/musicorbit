import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Camera,
  CheckCircle2,
  Clock,
  Download,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Square,
  Trash2,
  X,
} from "lucide-react";
import type {
  AcquisitionStatusResponse,
  DownloadTransferItem,
  DownloadsListResponse,
  MissingTrackBatchItemState,
  MissingTrackBatchJobStatus,
  MissingTrackSearchCandidate,
  PlaylistDetailResponse,
  PlaylistMissingTrack,
} from "@musicorbit/shared";
import {
  cancelMissingTracksBatchSearch,
  deletePlaylist,
  dismissMissingPlaylistTrack,
  downloadMissingPlaylistTrack,
  fetchAcquisitionStatus,
  fetchDownloads,
  fetchMissingTracksBatchStatus,
  fetchPlaylistDetail,
  getPlaylistExportUrl,
  recheckMissingPlaylistTracks,
  removeTrackFromPlaylist,
  reorderPlaylistTracks,
  startMissingTracksBatchSearch,
} from "../api/client";
import { AlbumCover } from "../components/AlbumCover";
import { EditPlaylistCoverModal } from "../components/EditPlaylistCoverModal";
import { PlaylistCover } from "../components/PlaylistCover";
import { usePlayer } from "../context/PlayerContext";
import { formatCodec, formatDuration, formatTotalDuration } from "../utils/format";

interface PlaylistDetailViewProps {
  playlistId: number;
  canUseSoulseek?: boolean;
  onBack: () => void;
  onSelectAlbum: (albumId: number) => void;
  onSelectArtist: (artistId: number) => void;
  onPlaylistsChanged: () => void;
}

function formatBytesShort(bytes: number): string {
  if (!bytes || bytes <= 0) return "";
  const mb = bytes / (1024 * 1024);
  return `${mb.toFixed(1)} MB`;
}

function formatSpeedShort(bytesPerSec: number): string {
  if (!bytesPerSec || bytesPerSec <= 0) return "";
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.round(bytesPerSec / 1024)} KB/s`;
}

function formatCandidateLabel(c: MissingTrackSearchCandidate): string {
  const fmt = c.extension.toUpperCase();
  const br = c.bitRate ? `${c.bitRate} kbps` : c.isLossless ? "Lossless" : "";
  const size = formatBytesShort(c.size);
  const slot = c.hasFreeUploadSlot ? "free slot" : `queue ${c.queueLength}`;
  return [fmt, br, size, `@${c.username}`, slot].filter(Boolean).join(" · ");
}

function normalizeMatchText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatTransferStateLabel(tx: DownloadTransferItem): string {
  const lower = tx.state.toLowerCase();
  if (tx.isCompleted) return "Downloaded";
  if (tx.isFailed) {
    if (lower.includes("timedout")) return "Timed out";
    if (lower.includes("rejected")) return "Rejected";
    if (lower.includes("cancelled") || lower.includes("aborted")) return "Cancelled";
    return "Failed";
  }
  if (lower.includes("inprogress") || tx.percentComplete > 0) {
    return `Downloading ${Math.round(tx.percentComplete)}%`;
  }
  if (lower.includes("remotely")) return "Queued (Remote)";
  if (lower.includes("locally")) return "Queued (Local)";
  if (lower.includes("initializing") || lower.includes("requested")) return "Connecting…";
  return tx.state || "Queued";
}

function matchTransferForMissingTrack(
  mt: PlaylistMissingTrack,
  transfers: DownloadTransferItem[],
): DownloadTransferItem | null {
  if (transfers.length === 0) return null;

  // 1. Exact match by persisted slskd username + remote filename
  if (mt.downloadUsername && mt.downloadFilename) {
    const exact = transfers.find(
      (t) => t.username === mt.downloadUsername && t.filename === mt.downloadFilename,
    );
    if (exact) return exact;

    const targetBase = mt.downloadFilename.split(/[\\/]+/).pop()?.toLowerCase() ?? "";
    if (targetBase) {
      const byBase = transfers.find(
        (t) => t.username === mt.downloadUsername && t.basename.toLowerCase() === targetBase,
      );
      if (byBase) return byBase;
    }
  }

  // 2. Fuzzy title/artist fallback for tracks queued before download_filename was persisted
  const normTitle = normalizeMatchText(mt.title);
  if (!normTitle) return null;
  const titleWords = normTitle.split(" ").filter((w) => w.length >= 2);
  const primaryArtist = normalizeMatchText(mt.artist.split(/[;,]/)[0] ?? mt.artist);

  let best: { score: number; tx: DownloadTransferItem } | null = null;
  for (const tx of transfers) {
    const normBase = normalizeMatchText(tx.basename);
    const normDir = normalizeMatchText(tx.directory);
    let score = 0;

    if (normBase.includes(normTitle)) {
      score += 100;
    } else if (titleWords.length >= 2) {
      const matched = titleWords.filter((w) => normBase.includes(w)).length;
      if (matched / titleWords.length < 0.75) continue;
      score += Math.round((matched / titleWords.length) * 80);
    } else {
      continue;
    }

    if (primaryArtist && (normBase.includes(primaryArtist) || normDir.includes(primaryArtist))) {
      score += 40;
    } else if (normTitle.length < 6) {
      // Avoid matching very short single-word titles without an artist match
      continue;
    }

    // Prefer active > completed > failed when multiple historical transfers exist for the same track
    if (tx.isActive) score += 15;
    else if (tx.isCompleted) score += 10;

    if (!best || score > best.score) {
      best = { score, tx };
    }
  }

  return best?.tx ?? null;
}

export function PlaylistDetailView({
  playlistId,
  canUseSoulseek = true,
  onBack,
  onSelectAlbum,
  onSelectArtist,
  onPlaylistsChanged,
}: PlaylistDetailViewProps) {
  const [detail, setDetail] = useState<PlaylistDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [slskdStatus, setSlskdStatus] = useState<AcquisitionStatusResponse | null>(null);
  const [batchJob, setBatchJob] = useState<MissingTrackBatchJobStatus | null>(null);
  const [downloads, setDownloads] = useState<DownloadsListResponse | null>(null);
  const [concurrency, setConcurrency] = useState<number>(1);
  const [selectedCandidateIdx, setSelectedCandidateIdx] = useState<Record<number, number>>({});
  const [downloadingIds, setDownloadingIds] = useState<Record<number, boolean>>({});
  const [downloadErrors, setDownloadErrors] = useState<Record<number, string>>({});
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [downloadAllProgress, setDownloadAllProgress] = useState<{
    current: number;
    total: number;
  } | null>(null);
  const [downloadAllNotice, setDownloadAllNotice] = useState<string | null>(null);
  const [rechecking, setRechecking] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);
  const [recheckNotice, setRecheckNotice] = useState<string | null>(null);
  const [coverModalOpen, setCoverModalOpen] = useState(false);
  const prevCompletedTransferCountRef = useRef<number>(0);
  const { currentTrack, isPlaying, playQueue, togglePlay } = usePlayer();

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, acq, job] = await Promise.all([
        fetchPlaylistDetail(playlistId),
        fetchAcquisitionStatus().catch(() => null),
        canUseSoulseek ? fetchMissingTracksBatchStatus(playlistId).catch(() => null) : Promise.resolve(null),
      ]);
      setDetail(res);
      setSlskdStatus(acq);
      if (job && job.items.length > 0) {
        setBatchJob(job);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load playlist");
    } finally {
      setLoading(false);
    }
  }, [playlistId, canUseSoulseek]);

  const refreshPlaylistSilently = useCallback(async () => {
    try {
      const next = await fetchPlaylistDetail(playlistId);
      setDetail((prev) => {
        if (
          prev &&
          (prev.tracks.length !== next.tracks.length ||
            prev.missingTracks.length !== next.missingTracks.length)
        ) {
          onPlaylistsChanged();
        }
        return next;
      });
    } catch {
      // Non-fatal background refresh
    }
  }, [playlistId, onPlaylistsChanged]);

  const refreshDownloads = useCallback(async () => {
    try {
      const next = await fetchDownloads();
      setDownloads(next);
    } catch {
      // Non-fatal if slskd is temporarily unreachable
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Poll batch search status while running so per-song progress updates live
  useEffect(() => {
    if (batchJob?.state !== "running") return;
    const timer = window.setInterval(() => {
      void fetchMissingTracksBatchStatus(playlistId)
        .then((next) => setBatchJob(next))
        .catch(() => {});
    }, 800);
    return () => window.clearInterval(timer);
  }, [batchJob?.state, playlistId]);

  const hasQueuedMissingTracks = useMemo(
    () => Boolean(detail?.missingTracks.some((m) => m.status === "queued")),
    [detail?.missingTracks],
  );
  const canPollDownloads = Boolean(
    slskdStatus?.configured && slskdStatus?.connected && canUseSoulseek && hasQueuedMissingTracks,
  );

  // Poll live slskd transfer progress whenever any missing track is queued
  useEffect(() => {
    if (!canPollDownloads) return;
    void refreshDownloads();
    const timer = window.setInterval(() => {
      void refreshDownloads();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [canPollDownloads, refreshDownloads]);

  // Silently refresh playlist detail every 12s while downloads are queued so newly auto-imported
  // tracks smoothly move out of Missing Tracks into the playlist without a manual page reload.
  useEffect(() => {
    if (!hasQueuedMissingTracks) return;
    const timer = window.setInterval(() => {
      void refreshPlaylistSilently();
    }, 12_000);
    return () => window.clearInterval(timer);
  }, [hasQueuedMissingTracks, refreshPlaylistSilently]);

  const batchItemsById = useMemo(() => {
    const map = new Map<number, MissingTrackBatchItemState>();
    for (const item of batchJob?.items ?? []) {
      map.set(item.missingTrackId, item);
    }
    return map;
  }, [batchJob]);

  const transfersByMissingId = useMemo(() => {
    const map = new Map<number, DownloadTransferItem>();
    const transfers = downloads?.transfers ?? [];
    if (!detail || transfers.length === 0) return map;
    for (const mt of detail.missingTracks) {
      if (mt.status !== "queued") continue;
      const match = matchTransferForMissingTrack(mt, transfers);
      if (match) {
        map.set(mt.id, match);
      }
    }
    return map;
  }, [detail, downloads]);

  const downloadSummary = useMemo(() => {
    if (!detail) return null;
    const queuedTracks = detail.missingTracks.filter((m) => m.status === "queued");
    if (queuedTracks.length === 0) return null;

    let downloading = 0;
    let queued = 0;
    let completed = 0;
    let failed = 0;
    let pctSum = 0;
    let matchedCount = 0;

    for (const mt of queuedTracks) {
      const tx = transfersByMissingId.get(mt.id);
      if (!tx) {
        queued += 1;
        continue;
      }
      matchedCount += 1;
      if (tx.isCompleted) {
        completed += 1;
        pctSum += 100;
      } else if (tx.isFailed) {
        failed += 1;
      } else if (tx.percentComplete > 0 || tx.state.toLowerCase().includes("inprogress")) {
        downloading += 1;
        pctSum += Math.min(100, Math.max(0, tx.percentComplete));
      } else {
        queued += 1;
      }
    }

    const activeTotal = Math.max(1, queuedTracks.length - failed);
    const overallPct = Math.round(pctSum / activeTotal);

    return {
      totalQueued: queuedTracks.length,
      matchedCount,
      downloading,
      queued,
      completed,
      failed,
      overallPct,
    };
  }, [detail, transfersByMissingId]);

  // Trigger an immediate silent playlist refresh whenever another transfer completes
  useEffect(() => {
    const completedNow = downloadSummary?.completed ?? 0;
    if (completedNow > prevCompletedTransferCountRef.current) {
      void refreshPlaylistSilently();
    }
    prevCompletedTransferCountRef.current = completedNow;
  }, [downloadSummary?.completed, refreshPlaylistSilently]);

  const handleMove = async (index: number, delta: -1 | 1) => {
    if (!detail) return;
    const nextIdx = index + delta;
    if (nextIdx < 0 || nextIdx >= detail.tracks.length) return;
    const ids = detail.tracks.map((t) => t.id);
    const [moved] = ids.splice(index, 1);
    if (moved === undefined) return;
    ids.splice(nextIdx, 0, moved);
    const updated = await reorderPlaylistTracks(playlistId, ids);
    setDetail(updated);
    onPlaylistsChanged();
  };

  const handleRemove = async (trackId: number) => {
    const updated = await removeTrackFromPlaylist(playlistId, trackId);
    setDetail(updated);
    onPlaylistsChanged();
  };

  const handleDeletePlaylist = async () => {
    await deletePlaylist(playlistId);
    onPlaylistsChanged();
    onBack();
  };

  const handleStartBatchSearch = async (missingTrackIds?: number[]) => {
    setBatchError(null);
    setDownloadAllNotice(null);
    if (missingTrackIds && missingTrackIds.length > 0) {
      const retrySet = new Set(missingTrackIds);
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              missingTracks: prev.missingTracks.map((m) =>
                retrySet.has(m.id)
                  ? { ...m, status: "missing", downloadUsername: null, downloadFilename: null }
                  : m,
              ),
            }
          : prev,
      );
      setDownloadErrors((prev) => {
        const next = { ...prev };
        for (const id of missingTrackIds) delete next[id];
        return next;
      });
    }
    try {
      const next = await startMissingTracksBatchSearch(playlistId, {
        missingTrackIds,
        concurrency,
      });
      setBatchJob(next);
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "Could not start Soulseek search");
    }
  };

  const handleCancelBatchSearch = async () => {
    try {
      const next = await cancelMissingTracksBatchSearch(playlistId);
      setBatchJob(next);
    } catch {
      // Non-fatal
    }
  };

  const handleDownloadCandidate = async (
    missingTrackId: number,
    candidate: MissingTrackSearchCandidate,
    opts?: { clearBannerError?: boolean; refreshAfter?: boolean },
  ): Promise<{ ok: boolean; error?: string }> => {
    const clearBannerError = opts?.clearBannerError ?? true;
    const refreshAfter = opts?.refreshAfter ?? true;
    setDownloadingIds((prev) => ({ ...prev, [missingTrackId]: true }));
    if (clearBannerError) {
      setBatchError(null);
      setDownloadAllNotice(null);
    }
    try {
      await downloadMissingPlaylistTrack(playlistId, missingTrackId, {
        username: candidate.username,
        filename: candidate.filename,
        size: candidate.size,
      });
      setDownloadErrors((prev) => {
        if (!(missingTrackId in prev)) return prev;
        const next = { ...prev };
        delete next[missingTrackId];
        return next;
      });
      setDetail((prev) =>
        prev
          ? {
              ...prev,
              missingTracks: prev.missingTracks.map((m) =>
                m.id === missingTrackId
                  ? {
                      ...m,
                      status: "queued",
                      downloadUsername: candidate.username,
                      downloadFilename: candidate.filename,
                    }
                  : m,
              ),
            }
          : prev,
      );
      setBatchJob((prev) =>
        prev
          ? {
              ...prev,
              items: prev.items.map((item) =>
                item.missingTrackId === missingTrackId ? { ...item, state: "queued" } : item,
              ),
            }
          : prev,
      );
      if (refreshAfter) {
        void refreshDownloads();
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Failed to enqueue download";
      setDownloadErrors((prev) => ({ ...prev, [missingTrackId]: msg }));
      if (clearBannerError) {
        setBatchError(msg);
      }
      return { ok: false, error: msg };
    } finally {
      setDownloadingIds((prev) => ({ ...prev, [missingTrackId]: false }));
    }
  };

  const foundDownloadables = useMemo(() => {
    if (!detail) return [];
    const list: Array<{
      missingTrackId: number;
      candidate: MissingTrackSearchCandidate;
      candidates: MissingTrackSearchCandidate[];
      chosenIdx: number;
    }> = [];
    for (const track of detail.missingTracks) {
      if (track.status === "queued") continue;
      const item = batchItemsById.get(track.id);
      if (!item || item.state !== "found" || item.candidates.length === 0) continue;
      const chosenIdx = selectedCandidateIdx[track.id] ?? 0;
      const cand = item.candidates[chosenIdx] ?? item.candidates[0];
      if (cand) {
        list.push({
          missingTrackId: track.id,
          candidate: cand,
          candidates: item.candidates,
          chosenIdx,
        });
      }
    }
    return list;
  }, [detail, batchItemsById, selectedCandidateIdx]);

  const handleDownloadAllFound = async () => {
    if (foundDownloadables.length === 0) return;
    const snapshot = [...foundDownloadables];
    setDownloadingAll(true);
    setBatchError(null);
    setDownloadAllNotice(null);
    setDownloadAllProgress({ current: 0, total: snapshot.length });

    let queuedCount = 0;
    let failedCount = 0;
    let fallbackCount = 0;
    const failedPeers = new Set<string>();

    try {
      for (let idx = 0; idx < snapshot.length; idx += 1) {
        const entry = snapshot[idx]!;
        setDownloadAllProgress({ current: idx + 1, total: snapshot.length });

        // Build ordered attempts: prefer selected candidate unless its peer already failed in this
        // batch and a healthy alternate peer exists, plus up to 2 fallback peers.
        const indexed = entry.candidates.map((cand, cIdx) => ({ cand, cIdx }));
        const preferred = indexed[entry.chosenIdx] ?? indexed[0]!;
        const rest = indexed.filter((x) => x.cIdx !== preferred.cIdx);
        const ordered = [
          ...(!failedPeers.has(preferred.cand.username) ? [preferred] : []),
          ...rest.filter((x) => !failedPeers.has(x.cand.username)),
          ...(failedPeers.has(preferred.cand.username) ? [preferred] : []),
        ];

        // Try up to 3 distinct peers before marking this track failed
        const triedUsers = new Set<string>();
        const attempts: typeof ordered = [];
        for (const opt of ordered) {
          if (triedUsers.has(opt.cand.username)) continue;
          triedUsers.add(opt.cand.username);
          attempts.push(opt);
          if (attempts.length >= 3) break;
        }

        let succeeded = false;
        for (let attemptIdx = 0; attemptIdx < attempts.length; attemptIdx += 1) {
          const attempt = attempts[attemptIdx]!;
          const res = await handleDownloadCandidate(entry.missingTrackId, attempt.cand, {
            clearBannerError: false,
            refreshAfter: false,
          });
          if (res.ok) {
            succeeded = true;
            queuedCount += 1;
            if (attempt.cIdx !== entry.chosenIdx) {
              fallbackCount += 1;
              setSelectedCandidateIdx((prev) => ({
                ...prev,
                [entry.missingTrackId]: attempt.cIdx,
              }));
            }
            break;
          }
          failedPeers.add(attempt.cand.username);
        }

        if (!succeeded) {
          failedCount += 1;
        }
      }

      void refreshDownloads();

      if (failedCount === 0) {
        setDownloadAllNotice(
          `Queued all ${queuedCount} ${queuedCount === 1 ? "track" : "tracks"} in slskd${
            fallbackCount > 0 ? ` (${fallbackCount} auto-switched to an alternate peer)` : ""
          }.`,
        );
      } else {
        setBatchError(
          `Queued ${queuedCount} of ${snapshot.length} tracks in slskd — ${failedCount} ${
            failedCount === 1 ? "track" : "tracks"
          } failed (check the inline error under each skipped song).`,
        );
      }
    } finally {
      setDownloadingAll(false);
      setDownloadAllProgress(null);
    }
  };

  const handleRecheckLibrary = async () => {
    setRechecking(true);
    setRecheckNotice(null);
    setBatchError(null);
    try {
      const res = await recheckMissingPlaylistTracks(playlistId);
      setDetail({
        playlist: res.playlist,
        tracks: res.tracks,
        missingTracks: res.missingTracks,
      });
      onPlaylistsChanged();
      setRecheckNotice(
        res.newlyMatchedCount > 0
          ? `Matched ${res.newlyMatchedCount} newly available ${res.newlyMatchedCount === 1 ? "track" : "tracks"} from your library!`
          : "No newly scanned matches found yet.",
      );
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "Could not re-check library");
    } finally {
      setRechecking(false);
    }
  };

  const handleDismissMissing = async (missingId: number) => {
    try {
      const updated = await dismissMissingPlaylistTrack(playlistId, missingId);
      setDetail(updated);
      onPlaylistsChanged();
    } catch (err) {
      setBatchError(err instanceof Error ? err.message : "Could not dismiss track");
    }
  };

  if (loading) return <p className="text-sm text-zinc-400">Loading playlist…</p>;
  if (error || !detail) {
    return (
      <div className="space-y-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-2 text-sm text-zinc-400 hover:text-zinc-100"
        >
          <ArrowLeft className="h-4 w-4" /> Back to Playlists
        </button>
        <p className="text-sm text-red-400">{error ?? "Playlist not found"}</p>
      </div>
    );
  }

  const { playlist, tracks, missingTracks } = detail;
  const isBatchRunning = batchJob?.state === "running";
  const batchPct =
    batchJob && batchJob.total > 0
      ? Math.round((batchJob.completed / batchJob.total) * 100)
      : 0;
  const activeSearchingCount =
    batchJob?.items.filter((i) => i.state === "searching").length ?? 0;
  const slskdConfigured = Boolean(slskdStatus?.configured && canUseSoulseek);
  const slskdReady = Boolean(slskdStatus?.configured && slskdStatus?.connected && canUseSoulseek);

  return (
    <div className="space-y-8">
      <button
        type="button"
        onClick={onBack}
        className="inline-flex items-center gap-2 text-sm text-zinc-400 transition hover:text-zinc-100"
      >
        <ArrowLeft className="h-4 w-4" />
        Back to Playlists
      </button>

      <div className="flex flex-col gap-6 sm:flex-row sm:items-end">
        <button
          type="button"
          onClick={() => setCoverModalOpen(true)}
          title="Change playlist cover image"
          aria-label={`Change cover image for ${playlist.name}`}
          className="group relative h-44 w-44 shrink-0 overflow-hidden rounded-2xl shadow-xl focus:outline-none focus:ring-2 focus:ring-amber-500/70"
        >
          <PlaylistCover
            playlistId={playlist.id}
            coverHash={playlist.coverHash}
            coverAlbumId={playlist.coverAlbumId}
            alt={playlist.name}
            className="h-44 w-44 rounded-2xl"
            iconClassName="h-14 w-14"
          />
          <span className="absolute inset-0 flex flex-col items-center justify-center bg-zinc-950/65 text-zinc-100 opacity-0 transition group-hover:opacity-100 group-focus-visible:opacity-100 group-focus-within:opacity-100">
            <Camera className="h-6 w-6" />
            <span className="mt-1 text-xs font-medium">Edit Cover</span>
          </span>
        </button>

        <div className="min-w-0 flex-1 space-y-2">
          <p className="text-xs font-medium tracking-wider text-amber-400 uppercase">Playlist</p>
          <h2 className="text-3xl font-semibold tracking-tight text-zinc-50">{playlist.name}</h2>
          {playlist.description && (
            <p className="text-sm text-zinc-400">{playlist.description}</p>
          )}
          <p className="text-sm text-zinc-500">
            {playlist.trackCount} {playlist.trackCount === 1 ? "track" : "tracks"} ·{" "}
            {formatTotalDuration(playlist.totalDurationSeconds)}
            {missingTracks.length > 0 && (
              <span className="ml-2 text-amber-400">· {missingTracks.length} missing</span>
            )}
          </p>

          <div className="flex flex-wrap items-center gap-2.5 pt-3">
            <button
              type="button"
              disabled={tracks.length === 0}
              onClick={() => playQueue(tracks, 0)}
              className="inline-flex items-center gap-2 rounded-full bg-amber-500 px-5 py-2.5 text-sm font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-45"
            >
              <Play className="h-4 w-4 fill-current" />
              Play Playlist
            </button>

            <a
              href={getPlaylistExportUrl(playlist.id)}
              download
              className="inline-flex items-center gap-1.5 rounded-full border border-zinc-700 bg-zinc-900 px-4 py-2.5 text-sm font-medium text-zinc-200 transition hover:bg-zinc-800"
            >
              <Download className="h-4 w-4" />
              Export .m3u8
            </a>

            <button
              type="button"
              onClick={() => void handleDeletePlaylist()}
              className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 text-xs font-medium text-zinc-400 transition hover:border-red-500/40 hover:bg-red-500/10 hover:text-red-300"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Delete
            </button>
          </div>
        </div>
      </div>

      {/* Matched Library Tracks */}
      {tracks.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-zinc-800 bg-zinc-900/30 px-6 py-10 text-center text-sm text-zinc-400">
          {missingTracks.length > 0
            ? "None of these songs are in your local library yet. Search for them on Soulseek below!"
            : "This playlist has no tracks yet. Click the playlist icon on any track in your library to add songs here."}
        </div>
      ) : (
        <div className="divide-y divide-zinc-800/60 overflow-hidden rounded-2xl border border-zinc-800/80 bg-zinc-900/40">
          {tracks.map((track, idx) => {
            const active = currentTrack?.id === track.id;
            return (
              <div
                key={`${track.id}-${idx}`}
                onClick={() => {
                  if (active) togglePlay();
                  else playQueue(tracks, idx);
                }}
                role="button"
                tabIndex={0}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    if (active) togglePlay();
                    else playQueue(tracks, idx);
                  }
                }}
                className={`group flex items-center gap-3.5 px-4 py-2.5 text-sm transition ${
                  active ? "bg-amber-500/10" : "hover:bg-zinc-800/50"
                }`}
              >
                <span className="w-6 text-center text-xs text-zinc-500">
                  {active && isPlaying ? (
                    <Pause className="mx-auto h-3.5 w-3.5 fill-amber-400 text-amber-400" />
                  ) : (
                    idx + 1
                  )}
                </span>

                <AlbumCover
                  albumId={track.albumId}
                  alt={track.albumTitle}
                  className="h-9 w-9 shrink-0 rounded-md"
                  iconClassName="h-4 w-4"
                />

                <div className="min-w-0 flex-1">
                  <p
                    className={`truncate font-medium ${
                      active ? "text-amber-400" : "text-zinc-100"
                    }`}
                  >
                    {track.title}
                  </p>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectArtist(track.artistId);
                    }}
                    className="block max-w-full truncate text-xs text-zinc-400 hover:underline"
                  >
                    {track.artistName}
                  </button>
                </div>

                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onSelectAlbum(track.albumId);
                  }}
                  className="hidden max-w-[200px] truncate text-xs text-zinc-400 hover:underline md:block"
                >
                  {track.albumTitle}
                </button>

                <span className="hidden rounded bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-500 ring-1 ring-zinc-800 sm:inline">
                  {formatCodec(track.codec)}
                </span>

                <span className="hidden w-12 text-right font-mono text-xs text-zinc-400 sm:inline">
                  {formatDuration(track.durationSeconds)}
                </span>

                <div className="flex shrink-0 items-center gap-0.5 opacity-100 transition lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100">
                  <button
                    type="button"
                    disabled={idx === 0}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleMove(idx, -1);
                    }}
                    title="Move up"
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                  >
                    <ArrowUp className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={idx === tracks.length - 1}
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleMove(idx, 1);
                    }}
                    title="Move down"
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100 disabled:opacity-30"
                  >
                    <ArrowDown className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleRemove(track.id);
                    }}
                    title="Remove from playlist"
                    className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-red-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Missing Tracks & Rate-Limited Soulseek Batch Search */}
      {missingTracks.length > 0 && (
        <section className="space-y-4 rounded-2xl border border-zinc-800/90 bg-zinc-900/40 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <h3 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
                Missing Tracks
                <span className="rounded-full bg-amber-500/15 px-2 py-0.5 text-xs font-medium text-amber-300">
                  {missingTracks.length}
                </span>
              </h3>
              <p className="mt-0.5 text-xs text-zinc-400">
                {slskdConfigured ? (
                  <>
                    Songs from your imported playlist that aren&apos;t in your local library yet.
                    Batch search queries Soulseek politely a few tracks at a time to respect{" "}
                    <code className="text-zinc-300">slskd</code> limits.
                  </>
                ) : (
                  "Songs from your imported playlist that aren't in your local library yet."
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {slskdConfigured && (
                <>
                  <label className="flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-400">
                    <span>Limit:</span>
                    <select
                      value={concurrency}
                      disabled={isBatchRunning}
                      onChange={(e) => setConcurrency(Number(e.target.value))}
                      className="bg-transparent font-medium text-zinc-100 focus:outline-none disabled:opacity-50"
                    >
                      <option value={1} className="bg-zinc-900">
                        1 at a time
                      </option>
                      <option value={2} className="bg-zinc-900">
                        2 at a time
                      </option>
                      <option value={3} className="bg-zinc-900">
                        3 at a time
                      </option>
                    </select>
                  </label>

                  {isBatchRunning ? (
                    <button
                      type="button"
                      onClick={() => void handleCancelBatchSearch()}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/15 px-3.5 py-2 text-xs font-semibold text-red-200 transition hover:bg-red-500/25"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" />
                      Stop Search
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={!slskdReady}
                      onClick={() => void handleStartBatchSearch()}
                      title={
                        slskdReady
                          ? "Search all missing tracks on Soulseek respecting the concurrency limit"
                          : "slskd is currently unreachable"
                      }
                      className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-amber-400 disabled:opacity-45"
                    >
                      <Search className="h-3.5 w-3.5" />
                      Search All Missing
                    </button>
                  )}

                  {foundDownloadables.length > 0 && (
                    <button
                      type="button"
                      disabled={downloadingAll}
                      onClick={() => void handleDownloadAllFound()}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-500 px-3.5 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-45"
                    >
                      {downloadingAll ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      {downloadingAll && downloadAllProgress
                        ? `Queueing ${downloadAllProgress.current}/${downloadAllProgress.total}…`
                        : `Download All Found (${foundDownloadables.length})`}
                    </button>
                  )}
                </>
              )}

              <button
                type="button"
                disabled={rechecking}
                onClick={() => void handleRecheckLibrary()}
                title="Re-match missing tracks against your local library after downloading & scanning"
                className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-45"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${rechecking ? "animate-spin" : ""}`} />
                Re-check Library
              </button>
            </div>
          </div>

          {slskdConfigured && !slskdReady && (
            <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-200">
              <code>slskd</code> is configured but currently unreachable
              {slskdStatus?.error ? ` (${slskdStatus.error})` : ""}. Check that your{" "}
              <code>slskd</code> instance is running to search missing tracks.
            </div>
          )}

          {batchError && (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 p-3 text-xs text-red-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <span>{batchError}</span>
            </div>
          )}

          {downloadAllNotice && (
            <div className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <span>{downloadAllNotice}</span>
            </div>
          )}

          {recheckNotice && (
            <div className="flex items-start gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 p-3 text-xs text-emerald-200">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
              <span>{recheckNotice}</span>
            </div>
          )}

          {/* Batch Progress Bar */}
          {batchJob && batchJob.total > 0 && (
            <div className="space-y-1.5 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-medium text-zinc-200">
                  {batchJob.state === "running"
                    ? `Searching Soulseek (${activeSearchingCount}/${batchJob.concurrencyLimit} active) — ${batchJob.completed} of ${batchJob.total} finished`
                    : batchJob.state === "cancelled"
                      ? `Search stopped — ${batchJob.completed} of ${batchJob.total} checked`
                      : `Search finished — ${batchJob.foundCount} found, ${batchJob.notFoundCount} no matches`}
                </span>
                <span className="font-mono text-zinc-400">{batchPct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className={`h-full transition-all duration-300 ${
                    batchJob.state === "cancelled" ? "bg-zinc-500" : "bg-amber-400"
                  }`}
                  style={{ width: `${batchPct}%` }}
                />
              </div>
            </div>
          )}

          {/* Live Download Progress Summary */}
          {slskdConfigured && downloadSummary && (
            <div className="space-y-2 rounded-xl border border-zinc-800 bg-zinc-950/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <span className="font-medium text-zinc-200">
                    Soulseek Downloads ({downloadSummary.totalQueued})
                  </span>
                  {downloadSummary.downloading > 0 && (
                    <span className="inline-flex items-center gap-1 text-amber-300">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {downloadSummary.downloading} downloading
                    </span>
                  )}
                  {downloadSummary.queued > 0 && (
                    <span className="text-zinc-400">{downloadSummary.queued} queued</span>
                  )}
                  {downloadSummary.completed > 0 && (
                    <span className="text-emerald-400">
                      {downloadSummary.completed} downloaded
                    </span>
                  )}
                  {downloadSummary.failed > 0 && (
                    <span className="text-red-400">{downloadSummary.failed} failed</span>
                  )}
                </div>
                <span className="font-mono text-zinc-400">{downloadSummary.overallPct}%</span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full bg-emerald-400 transition-all duration-300"
                  style={{ width: `${Math.min(100, Math.max(0, downloadSummary.overallPct))}%` }}
                />
              </div>
              <p className="text-[11px] text-zinc-500">
                Completed downloads move into this playlist automatically once the inbox watcher
                imports them, or click <span className="text-zinc-300">Re-check Library</span>.
              </p>
            </div>
          )}

          {/* Per-Song Missing Track Rows */}
          <div className="divide-y divide-zinc-800/60 overflow-hidden rounded-xl border border-zinc-800/80 bg-zinc-950/40">
            {missingTracks.map((mt) => {
              const jobItem = batchItemsById.get(mt.id);
              const effectiveState =
                mt.status === "queued" ? "queued" : (jobItem?.state ?? "idle");
              const candidates = jobItem?.candidates ?? [];
              const chosenIdx = selectedCandidateIdx[mt.id] ?? 0;
              const chosenCandidate = candidates[chosenIdx] ?? candidates[0] ?? null;
              const isDownloading = Boolean(downloadingIds[mt.id]);
              const rowDownloadError = downloadErrors[mt.id] ?? null;
              const matchedTx =
                effectiveState === "queued" ? (transfersByMissingId.get(mt.id) ?? null) : null;
              const isTxInProgress = Boolean(
                matchedTx &&
                  matchedTx.isActive &&
                  (matchedTx.percentComplete > 0 ||
                    matchedTx.state.toLowerCase().includes("inprogress")),
              );

              return (
                <div
                  key={mt.id}
                  className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-sm"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-zinc-100">{mt.title}</p>
                    <p className="truncate text-xs text-zinc-400">
                      {mt.artist}
                      {mt.album ? ` · ${mt.album}` : ""}
                    </p>
                    {rowDownloadError && effectiveState !== "queued" && (
                      <p className="mt-0.5 truncate text-[11px] text-red-300/90" title={rowDownloadError}>
                        Download error: {rowDownloadError}
                      </p>
                    )}
                    {effectiveState === "queued" && matchedTx && (
                      <div className="mt-1 space-y-1">
                        <p className="truncate text-[11px] text-zinc-500">
                          @{matchedTx.username} · {formatBytesShort(matchedTx.size)}
                          {isTxInProgress && matchedTx.averageSpeed > 0
                            ? ` · ${formatSpeedShort(matchedTx.averageSpeed)}`
                            : ""}
                          {matchedTx.isCompleted
                            ? " · Waiting for auto-import…"
                            : matchedTx.isFailed
                              ? ` · ${matchedTx.state}`
                              : ""}
                        </p>
                        {matchedTx.isActive && (
                          <div className="h-1 max-w-xs overflow-hidden rounded-full bg-zinc-800">
                            <div
                              className={`h-full transition-all duration-300 ${
                                isTxInProgress ? "bg-amber-400" : "bg-zinc-600"
                              }`}
                              style={{
                                width: `${Math.min(100, Math.max(isTxInProgress ? 4 : 0, matchedTx.percentComplete))}%`,
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {effectiveState === "queued" && !matchedTx && mt.downloadUsername && (
                      <p className="mt-0.5 truncate text-[11px] text-zinc-500">
                        Peer: @{mt.downloadUsername}
                      </p>
                    )}
                    {(effectiveState === "not_found" || effectiveState === "error") &&
                      jobItem?.detail && (
                        <p
                          className={`mt-0.5 truncate text-[11px] ${
                            effectiveState === "error" ? "text-red-300/90" : "text-zinc-500"
                          }`}
                        >
                          {jobItem.detail}
                        </p>
                      )}
                  </div>

                  {/* Live Per-Song Status & Inline Actions */}
                  <div className="flex flex-wrap items-center gap-2">
                    {effectiveState === "pending" && (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-zinc-800 px-2.5 py-1 text-xs text-zinc-400">
                        <Clock className="h-3 w-3" />
                        Waiting…
                      </span>
                    )}

                    {effectiveState === "searching" && (
                      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-300 ring-1 ring-amber-500/30">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Searching…
                      </span>
                    )}

                    {effectiveState === "found" && chosenCandidate && (
                      <>
                        <select
                          value={chosenIdx}
                          onChange={(e) =>
                            setSelectedCandidateIdx((prev) => ({
                              ...prev,
                              [mt.id]: Number(e.target.value),
                            }))
                          }
                          aria-label={`Select match for ${mt.title}`}
                          className="max-w-[260px] truncate rounded-lg border border-emerald-500/30 bg-zinc-900 px-2.5 py-1 text-xs text-emerald-200 focus:border-emerald-400 focus:outline-none"
                        >
                          {candidates.map((cand, idx) => (
                            <option
                              key={`${cand.username}-${cand.filename}-${idx}`}
                              value={idx}
                              className="bg-zinc-900 text-zinc-100"
                            >
                              {formatCandidateLabel(cand)}
                            </option>
                          ))}
                        </select>
                        <button
                          type="button"
                          disabled={isDownloading}
                          onClick={() => void handleDownloadCandidate(mt.id, chosenCandidate)}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-500 px-2.5 py-1 text-xs font-semibold text-zinc-950 transition hover:bg-emerald-400 disabled:opacity-45"
                        >
                          {isDownloading ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Download className="h-3 w-3" />
                          )}
                          Download
                        </button>
                      </>
                    )}

                    {effectiveState === "queued" && (
                      <>
                        {matchedTx ? (
                          matchedTx.isCompleted ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300 ring-1 ring-emerald-500/30">
                              <CheckCircle2 className="h-3.5 w-3.5" />
                              Downloaded
                            </span>
                          ) : matchedTx.isFailed ? (
                            <span
                              title={matchedTx.state}
                              className="inline-flex items-center gap-1.5 rounded-full bg-red-500/15 px-2.5 py-1 text-xs font-medium text-red-300 ring-1 ring-red-500/30"
                            >
                              <AlertCircle className="h-3.5 w-3.5" />
                              {formatTransferStateLabel(matchedTx)}
                            </span>
                          ) : isTxInProgress ? (
                            <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-500/15 px-2.5 py-1 text-xs font-medium text-amber-300 ring-1 ring-amber-500/30">
                              <Loader2 className="h-3 w-3 animate-spin" />
                              {formatTransferStateLabel(matchedTx)}
                            </span>
                          ) : (
                            <span
                              title={matchedTx.state}
                              className="inline-flex items-center gap-1.5 rounded-full bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-300 ring-1 ring-sky-500/30"
                            >
                              <Clock className="h-3 w-3" />
                              {formatTransferStateLabel(matchedTx)}
                            </span>
                          )
                        ) : (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300 ring-1 ring-emerald-500/30">
                            <CheckCircle2 className="h-3.5 w-3.5" />
                            Queued in slskd
                          </span>
                        )}

                        {slskdConfigured &&
                          (matchedTx?.isFailed || (downloads !== null && !matchedTx)) && (
                            <button
                              type="button"
                              disabled={!slskdReady || isBatchRunning}
                              onClick={() => void handleStartBatchSearch([mt.id])}
                              title="Re-search Soulseek for a different peer"
                              className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-40"
                            >
                              <Search className="h-3 w-3" />
                              Retry
                            </button>
                          )}
                      </>
                    )}

                    {effectiveState === "not_found" && (
                      <span
                        title={jobItem?.detail ?? "No Soulseek matches found"}
                        className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs ${
                          jobItem?.timedOut
                            ? "bg-amber-500/10 text-amber-300 ring-1 ring-amber-500/25"
                            : "bg-zinc-800/80 text-zinc-400"
                        }`}
                      >
                        {jobItem?.timedOut ? (
                          <>
                            <Clock className="h-3 w-3" />
                            Timed out
                          </>
                        ) : (
                          "No matches"
                        )}
                      </span>
                    )}

                    {effectiveState === "error" && (
                      <span
                        title={jobItem?.error ?? "Search error"}
                        className="inline-flex items-center gap-1 rounded-full bg-red-500/15 px-2.5 py-1 text-xs text-red-300"
                      >
                        <AlertCircle className="h-3 w-3" />
                        Error
                      </span>
                    )}

                    {slskdConfigured &&
                      (effectiveState === "idle" ||
                        effectiveState === "not_found" ||
                        effectiveState === "error") && (
                        <button
                          type="button"
                          disabled={!slskdReady || isBatchRunning}
                          onClick={() => void handleStartBatchSearch([mt.id])}
                          title="Search Soulseek for this track"
                          className="inline-flex items-center gap-1 rounded-lg border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs font-medium text-zinc-200 transition hover:bg-zinc-800 disabled:opacity-40"
                        >
                          <Search className="h-3 w-3" />
                          Search
                        </button>
                      )}

                    <button
                      type="button"
                      onClick={() => void handleDismissMissing(mt.id)}
                      title="Dismiss from missing list"
                      aria-label={`Dismiss ${mt.title}`}
                      className="rounded-lg p-1 text-zinc-500 transition hover:bg-zinc-800 hover:text-zinc-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}
      {coverModalOpen && (
        <EditPlaylistCoverModal
          playlist={playlist}
          playlistTracks={tracks}
          onClose={() => setCoverModalOpen(false)}
          onUpdated={(updated) => {
            setDetail((prev) => (prev ? { ...prev, playlist: updated } : prev));
            onPlaylistsChanged();
          }}
        />
      )}
    </div>
  );
}
