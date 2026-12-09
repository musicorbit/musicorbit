import type {
  MissingTrackBatchItemState,
  MissingTrackBatchJobStatus,
  MissingTrackSearchCandidate,
  PlaylistMissingTrack,
  SoulseekReleaseGroup,
} from "@musicorbit/shared";
import type { SlskdClient } from "./acquisition/slskd.js";
import type { ActivityLogService } from "./activityLog.js";
import { normalizeForMatching } from "./playlistImport.js";

const DEFAULT_CONCURRENCY = 1;
const MAX_CONCURRENCY = 3;
const MAX_CANDIDATES_PER_TRACK = 6;

export interface PlaylistBatchSearchOptions {
  slskdClient: SlskdClient;
  activityLog?: ActivityLogService;
  /** Polite stagger between launching searches so slskd/Soulseek never sees a burst. */
  staggerMs?: number;
  /** Poll interval while waiting for slskd responses. */
  pollIntervalMs?: number;
  /** Timeout passed to slskd for each search (must be strictly shorter than searchWaitMs so slskd completes & flushes responses). */
  slskdSearchTimeoutMs?: number;
  /** Cap peer responses per search so popular songs finish and flush quickly instead of staying InProgress. */
  responseLimit?: number;
  /** Max active-search wait time in MusicOrbit before giving up on a track. */
  searchWaitMs?: number;
  /** Extra settle window after the first match arrives so lossless peers can trickle in. */
  settleAfterFirstMatchMs?: number;
}

interface ActiveBatchJob {
  status: MissingTrackBatchJobStatus;
  cancelled: boolean;
  totalRawGroupsSeen: number;
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildSearchQuery(title: string, artist: string): string {
  const cleanTitle = title
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
    .replace(
      /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring|with\b|from\s+the\s+(?:series|motion\s+picture|film|soundtrack)|remaster(?:ed)?|deluxe|bonus|radio\s+edit|album\s+version|explicit|clean)[^)\]]*[\)\]]/gi,
      " ",
    )
    .replace(
      /\s+-\s+(?:\d{4}\s*)?(?:remaster(?:ed)?|deluxe|bonus(?:\s+track)?|radio\s+edit|single\s+version|album\s+version|from\s+the\s+(?:series|motion\s+picture|film|soundtrack)).*$/i,
      " ",
    )
    .replace(/[^\p{L}\p{N}\s'-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const primaryArtist =
    artist
      .replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, "")
      .split(/[;,]/)[0]
      ?.replace(/[^\p{L}\p{N}\s'-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim() ?? "";

  const query = `${primaryArtist} ${cleanTitle}`.trim();
  return query.slice(0, 120);
}

/**
 * Extracts and ranks individual song candidates from slskd release groups for a single missing track.
 * Prefers unlocked files whose filename matches the target track title, lossless FLAC, high-bitrate MP3,
 * free upload slots, and fast peers.
 */
export function rankTrackCandidates(
  groups: SoulseekReleaseGroup[],
  targetTitle: string,
  targetArtist: string,
): MissingTrackSearchCandidate[] {
  const normTitle = normalizeForMatching(targetTitle);
  const titleWords = normTitle.split(" ").filter((w) => w.length >= 2);
  const primaryArtist = normalizeForMatching(targetArtist.split(/[;,]/)[0] ?? targetArtist);

  const scored: Array<{ score: number; candidate: MissingTrackSearchCandidate }> = [];

  for (const group of groups) {
    const normFolder = normalizeForMatching(group.directoryPath);

    for (const file of group.files) {
      if (file.isLocked) continue;

      const baseNoExt = file.basename.replace(/\.[^.]+$/, "");
      const normFile = normalizeForMatching(baseNoExt);
      const normFull = `${normFolder} ${normFile}`;

      let score = 0;

      // Filename match against target title
      if (normTitle && normFile.includes(normTitle)) {
        score += 500;
      } else if (titleWords.length > 0) {
        const matchedWords = titleWords.filter((w) => normFile.includes(w)).length;
        const ratio = matchedWords / titleWords.length;
        if (ratio < 0.5) continue; // Skip unrelated tracks in the same album folder
        score += Math.round(ratio * 350);
      }

      // Bonus if artist appears in filename or directory path
      if (primaryArtist && normFull.includes(primaryArtist)) {
        score += 120;
      }

      const isLossless = file.extension === "flac" || file.extension === "wav";
      if (isLossless) {
        score += 320;
      } else if ((file.bitRate ?? 0) >= 300) {
        score += 180;
      } else if ((file.bitRate ?? 0) >= 192) {
        score += 90;
      }

      if (group.hasFreeUploadSlot) score += 160;
      score += Math.min(100, Math.floor(group.uploadSpeed / 30_000));
      score -= Math.min(80, group.queueLength * 3);

      scored.push({
        score,
        candidate: {
          username: group.username,
          filename: file.filename,
          basename: file.basename,
          directoryPath: group.directoryPath,
          folderName: group.folderName,
          size: file.size,
          extension: file.extension,
          bitRate: file.bitRate,
          isLossless,
          hasFreeUploadSlot: group.hasFreeUploadSlot,
          uploadSpeed: group.uploadSpeed,
          queueLength: group.queueLength,
        },
      });
    }
  }

  scored.sort((a, b) => b.score - a.score);

  // Deduplicate by username + filename
  const seen = new Set<string>();
  const results: MissingTrackSearchCandidate[] = [];
  for (const item of scored) {
    const key = `${item.candidate.username}:${item.candidate.filename}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(item.candidate);
    if (results.length >= MAX_CANDIDATES_PER_TRACK) break;
  }

  return results;
}

/**
 * Coordinates polite, concurrency-limited Soulseek searches across a playlist's missing tracks,
 * exposing live per-song progress and cleaning up temporary slskd searches automatically.
 */
export class PlaylistBatchSearchService {
  private readonly slskdClient: SlskdClient;
  private readonly activityLog?: ActivityLogService;
  private readonly staggerMs: number;
  private readonly pollIntervalMs: number;
  private readonly slskdSearchTimeoutMs: number;
  private readonly responseLimit: number;
  private readonly searchWaitMs: number;
  private readonly settleAfterFirstMatchMs: number;
  private readonly jobs = new Map<number, ActiveBatchJob>();

  constructor(opts: PlaylistBatchSearchOptions) {
    this.slskdClient = opts.slskdClient;
    this.activityLog = opts.activityLog;
    this.staggerMs = opts.staggerMs ?? 1500;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1500;
    this.slskdSearchTimeoutMs = opts.slskdSearchTimeoutMs ?? 15_000;
    this.responseLimit = opts.responseLimit ?? 40;
    // Always wait strictly longer than slskd's own searchTimeout so slskd transitions to
    // Completed and flushes its /responses array before MusicOrbit ever times out.
    this.searchWaitMs = opts.searchWaitMs ?? Math.max(45_000, this.slskdSearchTimeoutMs + 25_000);
    this.settleAfterFirstMatchMs =
      opts.settleAfterFirstMatchMs ?? Math.min(6_000, this.pollIntervalMs * 4);
  }

  getStatus(playlistId: number): MissingTrackBatchJobStatus {
    const existing = this.jobs.get(playlistId);
    if (existing) {
      return existing.status;
    }
    return {
      playlistId,
      state: "idle",
      concurrencyLimit: DEFAULT_CONCURRENCY,
      total: 0,
      completed: 0,
      foundCount: 0,
      notFoundCount: 0,
      errorCount: 0,
      items: [],
    };
  }

  cancel(playlistId: number): MissingTrackBatchJobStatus {
    const existing = this.jobs.get(playlistId);
    if (!existing) return this.getStatus(playlistId);
    existing.cancelled = true;
    if (existing.status.state === "running") {
      existing.status.state = "cancelled";
    }
    return existing.status;
  }

  markTrackQueued(playlistId: number, missingTrackId: number): void {
    const existing = this.jobs.get(playlistId);
    if (!existing) return;
    const item = existing.status.items.find((i) => i.missingTrackId === missingTrackId);
    if (item) {
      item.state = "queued";
    }
  }

  removeTrackFromJob(playlistId: number, missingTrackId: number): void {
    const existing = this.jobs.get(playlistId);
    if (!existing) return;
    existing.status.items = existing.status.items.filter(
      (i) => i.missingTrackId !== missingTrackId,
    );
    this.recomputeCounts(existing.status);
  }

  startBatch(
    playlistId: number,
    missingTracks: PlaylistMissingTrack[],
    requestedConcurrency?: number,
    opts?: { includeQueued?: boolean },
  ): MissingTrackBatchJobStatus {
    const concurrencyLimit = Math.max(
      1,
      Math.min(MAX_CONCURRENCY, requestedConcurrency ?? DEFAULT_CONCURRENCY),
    );

    // Cancel any existing job on this playlist before starting a fresh one
    const prev = this.jobs.get(playlistId);
    if (prev && prev.status.state === "running") {
      prev.cancelled = true;
    }

    const items: MissingTrackBatchItemState[] = missingTracks.map((t) => ({
      missingTrackId: t.id,
      title: t.title,
      artist: t.artist,
      album: t.album,
      state: !opts?.includeQueued && t.status === "queued" ? "queued" : "pending",
      candidates: [],
      error: null,
    }));

    const status: MissingTrackBatchJobStatus = {
      playlistId,
      state: items.some((i) => i.state === "pending") ? "running" : "completed",
      concurrencyLimit,
      total: items.length,
      completed: items.filter((i) => i.state === "queued").length,
      foundCount: 0,
      notFoundCount: 0,
      errorCount: 0,
      items,
    };

    const job: ActiveBatchJob = { status, cancelled: false, totalRawGroupsSeen: 0 };
    this.jobs.set(playlistId, job);

    if (status.state === "running") {
      const pendingCount = items.filter((i) => i.state === "pending").length;
      this.activityLog?.info(
        "acquisition",
        `Started Soulseek batch search for ${pendingCount} missing ${pendingCount === 1 ? "track" : "tracks"} (limit: ${concurrencyLimit} at a time)`,
        { playlistId, pendingCount, concurrencyLimit },
      );
      void this.runPool(job);
    }

    return status;
  }

  private recomputeCounts(status: MissingTrackBatchJobStatus): void {
    status.total = status.items.length;
    status.foundCount = status.items.filter(
      (i) => i.state === "found" || (i.state === "queued" && i.candidates.length > 0),
    ).length;
    status.notFoundCount = status.items.filter((i) => i.state === "not_found").length;
    status.errorCount = status.items.filter((i) => i.state === "error").length;
    status.completed = status.items.filter(
      (i) => i.state !== "pending" && i.state !== "searching",
    ).length;
  }

  private async runPool(job: ActiveBatchJob): Promise<void> {
    const pendingIndices = job.status.items
      .map((item, idx) => (item.state === "pending" ? idx : -1))
      .filter((idx) => idx >= 0);

    let cursor = 0;
    let lastLaunchAt = 0;

    const worker = async (): Promise<void> => {
      while (!job.cancelled) {
        const nextPos = cursor;
        cursor += 1;
        const itemIdx = pendingIndices[nextPos];
        if (itemIdx === undefined) break;

        const item = job.status.items[itemIdx];
        if (!item) break;

        // Enforce polite minimum stagger between launching searches across workers
        if (this.staggerMs > 0) {
          const now = Date.now();
          const wait = lastLaunchAt + this.staggerMs - now;
          lastLaunchAt = Math.max(now, lastLaunchAt + this.staggerMs);
          if (wait > 0) {
            await sleep(wait);
          }
          if (job.cancelled) break;
        }

        await this.searchSingleItem(job, item);
        this.recomputeCounts(job.status);
      }
    };

    const workerCount = Math.min(job.status.concurrencyLimit, pendingIndices.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (job.cancelled) {
      job.status.state = "cancelled";
    } else {
      job.status.state = "completed";
    }
    this.recomputeCounts(job.status);

    const summary = `Soulseek batch search ${job.cancelled ? "stopped" : "finished"}: ${job.status.foundCount} found, ${job.status.notFoundCount} no matches${job.status.errorCount > 0 ? `, ${job.status.errorCount} errors` : ""}`;
    if (!job.cancelled && job.status.foundCount === 0 && job.status.notFoundCount > 0 && job.totalRawGroupsSeen === 0) {
      this.activityLog?.warn(
        "acquisition",
        `${summary} — slskd returned 0 peer responses (check Soulseek login/port forwarding or rate limits)`,
        {
          playlistId: job.status.playlistId,
          foundCount: job.status.foundCount,
          notFoundCount: job.status.notFoundCount,
          errorCount: job.status.errorCount,
        },
      );
    } else {
      this.activityLog?.info("acquisition", summary, {
        playlistId: job.status.playlistId,
        foundCount: job.status.foundCount,
        notFoundCount: job.status.notFoundCount,
        errorCount: job.status.errorCount,
      });
    }
  }

  private async searchSingleItem(
    job: ActiveBatchJob,
    item: MissingTrackBatchItemState,
  ): Promise<void> {
    item.state = "searching";
    item.error = null;
    item.timedOut = false;
    item.detail = null;

    const query = buildSearchQuery(item.title, item.artist);
    if (!query) {
      item.state = "not_found";
      item.detail = "Empty search query after cleaning title & artist";
      return;
    }

    let searchId: string | null = null;
    const startedAt = Date.now();
    try {
      const started = await this.slskdClient.startSearch(query, {
        searchTimeoutMs: this.slskdSearchTimeoutMs,
        responseLimit: this.responseLimit,
      });
      searchId = started.id;

      // Track active-search deadline separately from time spent waiting in slskd's internal queue
      let activeStartedAt: number | null = started.state.toLowerCase().includes("queued")
        ? null
        : Date.now();
      const hardCapDeadline = startedAt + Math.max(this.searchWaitMs * 2, 120_000);
      let latestCandidates: MissingTrackSearchCandidate[] = [];
      let firstMatchAt: number | null = null;
      let maxGroupsSeen = 0;
      let lastState = started.state;
      let lastIsComplete = started.isComplete;
      let lastResponseCount = started.responseCount;
      let lastFileCount = started.fileCount;
      let sampleFiles: string[] = [];
      let hitDeadline = false;
      let stoppedToFlush = false;

      while (!job.cancelled) {
        await sleep(this.pollIntervalMs);
        if (job.cancelled) break;

        let results = await this.slskdClient.getSearchResults(searchId);
        lastState = results.search.state;
        lastIsComplete = results.search.isComplete;
        lastResponseCount = Math.max(lastResponseCount, results.search.responseCount);
        lastFileCount = Math.max(lastFileCount, results.search.fileCount);

        const searchStateLower = lastState.toLowerCase();
        if (!searchStateLower.includes("queued") && activeStartedAt === null) {
          activeStartedAt = Date.now();
        }

        // Popular songs often stay InProgress past searchTimeout as peers keep trickling in,
        // while slskd holds back /responses until the search finishes. Explicitly stop it via
        // PUT /api/v0/searches/{id} once we've waited slskdSearchTimeoutMs with responses buffered.
        const nowBeforeCheck = Date.now();
        const readyToFlushBufferedResponses =
          !stoppedToFlush &&
          !results.search.isComplete &&
          results.groups.length === 0 &&
          lastResponseCount > 0 &&
          activeStartedAt !== null &&
          nowBeforeCheck - activeStartedAt >= this.slskdSearchTimeoutMs;

        if (readyToFlushBufferedResponses) {
          stoppedToFlush = true;
          await this.slskdClient.stopSearch(searchId).catch(() => {});
          await sleep(Math.min(500, this.pollIntervalMs));
          if (!job.cancelled) {
            results = await this.slskdClient.getSearchResults(searchId);
            lastState = results.search.state;
            lastIsComplete = results.search.isComplete;
            lastResponseCount = Math.max(lastResponseCount, results.search.responseCount);
            lastFileCount = Math.max(lastFileCount, results.search.fileCount);
          }
        }

        // If slskd just flipped to Completed and reports responses, give it one brief beat
        // to finish committing /responses if the first read came back empty.
        if (
          results.search.isComplete &&
          results.groups.length === 0 &&
          results.search.responseCount > 0
        ) {
          await sleep(Math.min(500, this.pollIntervalMs));
          if (!job.cancelled) {
            results = await this.slskdClient.getSearchResults(searchId);
            lastState = results.search.state;
            lastIsComplete = results.search.isComplete;
            lastResponseCount = Math.max(lastResponseCount, results.search.responseCount);
            lastFileCount = Math.max(lastFileCount, results.search.fileCount);
          }
        }

        maxGroupsSeen = Math.max(maxGroupsSeen, results.groups.length);
        if (sampleFiles.length === 0 && results.groups.length > 0) {
          sampleFiles = results.groups
            .flatMap((g) => g.files.map((f) => f.basename))
            .slice(0, 3);
        }
        latestCandidates = rankTrackCandidates(results.groups, item.title, item.artist);

        if (latestCandidates.length > 0 && firstMatchAt === null) {
          firstMatchAt = Date.now();
        }

        if (searchStateLower.includes("errored") && latestCandidates.length === 0) {
          throw new Error(`slskd search ended in state "${lastState}"`);
        }

        // Stop early once we have strong lossless free-slot matches, or after a short settle window
        // once any match has arrived, or when slskd completes.
        const strongLosslessCount = latestCandidates.filter(
          (c) => c.isLossless && c.hasFreeUploadSlot,
        ).length;
        const settledAfterFirstMatch =
          firstMatchAt !== null && Date.now() - firstMatchAt >= this.settleAfterFirstMatchMs;

        if (results.search.isComplete || strongLosslessCount >= 2 || settledAfterFirstMatch) {
          break;
        }

        const now = Date.now();
        const activeTimedOut =
          activeStartedAt !== null && now - activeStartedAt >= this.searchWaitMs;
        if (activeTimedOut || now >= hardCapDeadline) {
          // One last stop+flush attempt before giving up if slskd buffered any peer responses
          if (!stoppedToFlush && lastResponseCount > 0 && latestCandidates.length === 0) {
            stoppedToFlush = true;
            await this.slskdClient.stopSearch(searchId).catch(() => {});
            await sleep(Math.min(500, this.pollIntervalMs));
            if (!job.cancelled) {
              const flushed = await this.slskdClient.getSearchResults(searchId);
              lastState = flushed.search.state;
              lastIsComplete = flushed.search.isComplete;
              lastResponseCount = Math.max(lastResponseCount, flushed.search.responseCount);
              lastFileCount = Math.max(lastFileCount, flushed.search.fileCount);
              maxGroupsSeen = Math.max(maxGroupsSeen, flushed.groups.length);
              if (sampleFiles.length === 0 && flushed.groups.length > 0) {
                sampleFiles = flushed.groups
                  .flatMap((g) => g.files.map((f) => f.basename))
                  .slice(0, 3);
              }
              latestCandidates = rankTrackCandidates(flushed.groups, item.title, item.artist);
            }
          }
          if (latestCandidates.length === 0) {
            hitDeadline = true;
          }
          break;
        }
      }

      job.totalRawGroupsSeen += maxGroupsSeen;

      if (job.cancelled) {
        item.state = "pending";
        return;
      }

      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      item.candidates = latestCandidates;

      if (latestCandidates.length > 0) {
        item.state = "found";
        const best = latestCandidates[0]!;
        item.detail = `${latestCandidates.length} ${latestCandidates.length === 1 ? "match" : "matches"} in ${elapsedSec}s`;
        this.activityLog?.success(
          "acquisition",
          `Found ${latestCandidates.length} Soulseek ${latestCandidates.length === 1 ? "match" : "matches"} for "${item.artist} - ${item.title}" in ${elapsedSec}s (best: ${best.extension.toUpperCase()} @${best.username})`,
          {
            playlistId: job.status.playlistId,
            query,
            elapsedSec: Number(elapsedSec),
            slskdState: lastState,
            slskdResponses: lastResponseCount,
            slskdFiles: lastFileCount,
            audioGroups: maxGroupsSeen,
            matches: latestCandidates.length,
          },
        );
      } else {
        item.state = "not_found";
        const timedOut = hitDeadline || lastState.toLowerCase().includes("timedout");
        item.timedOut = timedOut;

        if (maxGroupsSeen > 0) {
          item.detail = `${maxGroupsSeen} audio folders returned, 0 matched track title`;
          this.activityLog?.warn(
            "acquisition",
            `No matching filename for "${item.artist} - ${item.title}" after ${elapsedSec}s (slskd returned ${lastResponseCount} responses / ${maxGroupsSeen} audio folders, 0 matched title)`,
            {
              playlistId: job.status.playlistId,
              query,
              elapsedSec: Number(elapsedSec),
              slskdState: lastState,
              slskdResponses: lastResponseCount,
              slskdFiles: lastFileCount,
              audioGroups: maxGroupsSeen,
              sampleFiles,
            },
          );
        } else if (timedOut) {
          item.detail = `Timed out after ${elapsedSec}s (${lastResponseCount} slskd responses, state: ${lastState})`;
          this.activityLog?.warn(
            "acquisition",
            `Soulseek search timed out after ${elapsedSec}s for "${item.artist} - ${item.title}" (query: "${query}", state: ${lastState}, responses: ${lastResponseCount}, files: ${lastFileCount})`,
            {
              playlistId: job.status.playlistId,
              query,
              elapsedSec: Number(elapsedSec),
              slskdState: lastState,
              isComplete: lastIsComplete,
              slskdResponses: lastResponseCount,
              slskdFiles: lastFileCount,
              audioGroups: maxGroupsSeen,
            },
          );
        } else {
          item.detail = `No Soulseek results in ${elapsedSec}s (state: ${lastState}, ${lastResponseCount} responses)`;
          this.activityLog?.warn(
            "acquisition",
            `No Soulseek matches for "${item.artist} - ${item.title}" in ${elapsedSec}s (query: "${query}", state: ${lastState}, responses: ${lastResponseCount}, files: ${lastFileCount})`,
            {
              playlistId: job.status.playlistId,
              query,
              elapsedSec: Number(elapsedSec),
              slskdState: lastState,
              isComplete: lastIsComplete,
              slskdResponses: lastResponseCount,
              slskdFiles: lastFileCount,
              audioGroups: maxGroupsSeen,
            },
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Soulseek search failed";
      item.error = msg;
      item.detail = msg;
      item.state = "error";
      this.activityLog?.error(
        "acquisition",
        `Soulseek search failed for "${item.artist} - ${item.title}": ${msg}`,
        { playlistId: job.status.playlistId, query, reason: msg },
      );
    } finally {
      if (searchId) {
        // Keep slskd's active search table clean so we don't leak search slots
        await this.slskdClient.deleteSearch(searchId).catch(() => {});
      }
    }
  }
}
