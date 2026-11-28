import type { LibraryArtistMatch } from "@musicorbit/shared";

const PAREN_FEAT_RE = /\s*[\(\[]\s*(?:feat\.?|ft\.?|featuring)\s+[^\)\]]+[\)\]]/gi;
const INLINE_FEAT_RE = /\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i;
const LEADING_FEAT_RE = /^(?:feat\.?|ft\.?|featuring|with)\s+/i;
// Note: match `×` or lowercase ` x ` only via separate check so uppercase "X" in "Lil Nas X" is never split!
const COLLAB_SPLIT_RE =
  /\s*(?:;\s*|\s+\/\s+|\s+(?:feat\.?|ft\.?|featuring|with|vs\.?)\s+|\s+[&+×]\s+|,\s+)\s*/i;
const LOWERCASE_X_SPLIT_RE = /\s+x\s+/;

function splitCollaboratorParts(value: string): string[] {
  const results: string[] = [];
  for (const chunk of value.split(COLLAB_SPLIT_RE)) {
    for (const sub of chunk.split(LOWERCASE_X_SPLIT_RE)) {
      const cleaned = cleanArtistName(sub).replace(LEADING_FEAT_RE, "").trim();
      if (cleaned) results.push(cleaned);
    }
  }
  return results;
}

/**
 * Collapses repeated whitespace and trims an artist name.
 */
export function cleanArtistName(name: string): string {
  return name.replace(/\s+/g, " ").trim();
}

/**
 * Normalizes an artist name for case- and diacritic-insensitive comparisons.
 */
export function normalizeArtistKey(name: string): string {
  return cleanArtistName(name)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

/**
 * Strips featured artist credits (`feat.`, `ft.`, `featuring`) from an artist string
 * without breaking real artist names or duos like `Macklemore & Ryan Lewis`.
 */
export function stripFeaturedArtists(name: string): string {
  const cleaned = cleanArtistName(name);
  if (!cleaned) return "";
  const stripped = cleaned
    .replace(PAREN_FEAT_RE, "")
    .replace(INLINE_FEAT_RE, "")
    .replace(/\s+/g, " ")
    .trim();
  return stripped || cleaned;
}

/**
 * Extracts a clean primary artist suitable for an Album Artist / folder fallback when
 * a file has no explicit `ALBUMARTIST` tag:
 *  - Uses the first entry of a multi-value `ARTIST` tag array (e.g. FLAC multi-artist tags)
 *  - Splits explicit multi-artist delimiters (`;` or ` / `) while keeping `AC/DC` intact
 *  - Strips `feat.` / `ft.` / `featuring` suffixes
 *  - Preserves `&` and `,` inside single artist names (`Simon & Garfunkel`, `Tyler, The Creator`)
 */
export function extractPrimaryArtistName(
  rawArtist: string,
  artistsArray?: string[] | null,
): string {
  const cleanList = (artistsArray ?? [])
    .map((entry) => cleanArtistName(entry))
    .filter(Boolean);

  let base = cleanList.length >= 2 ? cleanList[0]! : cleanArtistName(rawArtist);
  if (!base) return "";

  // Split explicit multi-value separators (`;` or spaced ` / ` so `AC/DC` stays intact)
  const explicitParts = base
    .split(/\s*;\s*|\s+\/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (explicitParts.length > 1) {
    base = explicitParts[0]!;
  }

  return stripFeaturedArtists(base);
}

/**
 * Returns true when an artist credit (on a track missing `ALBUMARTIST`) looks like
 * a collaboration or multi-artist credit that may belong under an existing artist folder.
 */
export function isAmbiguousArtistCredit(
  rawArtist: string,
  artistsArray?: string[] | null,
): boolean {
  const cleanList = (artistsArray ?? []).map((a) => cleanArtistName(a)).filter(Boolean);
  if (cleanList.length >= 2) return true;

  const cleaned = cleanArtistName(rawArtist);
  if (!cleaned) return false;

  if (PAREN_FEAT_RE.test(cleaned) || INLINE_FEAT_RE.test(cleaned)) {
    PAREN_FEAT_RE.lastIndex = 0;
    return true;
  }
  PAREN_FEAT_RE.lastIndex = 0;

  if (/\s*;\s*|\s+\/\s+|\s+(?:with|vs\.?)\s+|\s+[&×]\s+/i.test(cleaned) || /\s+x\s+/.test(cleaned)) {
    return true;
  }

  // Comma-separated collaborations (e.g. "Lucian, Fallow, Blest Jones") while sparing "Tyler, The Creator"
  if (/,\s+/.test(cleaned) && !/,\s*the\b/i.test(cleaned)) {
    return true;
  }

  return false;
}

/**
 * Finds existing artists in the user's library that match or closely relate to a
 * candidate artist credit (case variants, primary artist, collaborator, or prefix).
 */
export function findMatchingLibraryArtists(
  query: string,
  existingArtists: Array<{ id: number; name: string; trackCount: number }>,
  options?: { artistsArray?: string[] | null; limit?: number },
): LibraryArtistMatch[] {
  const limit = options?.limit ?? 5;
  const cleanedQuery = cleanArtistName(query);
  if (!cleanedQuery || existingArtists.length === 0) return [];

  const queryKey = normalizeArtistKey(cleanedQuery);
  const primaryName = extractPrimaryArtistName(cleanedQuery, options?.artistsArray);
  const primaryKey = normalizeArtistKey(primaryName);

  const componentKeys = new Set<string>();
  const rawSources = [cleanedQuery, ...(options?.artistsArray ?? [])];
  for (const src of rawSources) {
    for (const part of splitCollaboratorParts(cleanArtistName(src))) {
      const key = normalizeArtistKey(stripFeaturedArtists(part));
      if (key.length >= 2) componentKeys.add(key);
    }
  }

  const scored: Array<LibraryArtistMatch & { score: number }> = [];

  for (const artist of existingArtists) {
    const artistKey = normalizeArtistKey(artist.name);
    if (!artistKey || artistKey === "unknown artist") continue;

    let score = 0;
    let matchReason = "";

    if (artistKey === queryKey) {
      score = 100;
      matchReason =
        artist.name === cleanedQuery ? "Already in library" : "Same artist (different casing)";
    } else if (primaryKey && artistKey === primaryKey) {
      score = 95;
      matchReason = "Primary artist in library";
    } else if (componentKeys.has(artistKey)) {
      score = 85;
      matchReason = "Collaborator in library";
    } else if (
      artistKey.length >= 4 &&
      queryKey.length >= 4 &&
      (queryKey.startsWith(`${artistKey} `) ||
        artistKey.startsWith(`${queryKey} `) ||
        queryKey.includes(` ${artistKey} `) ||
        queryKey.endsWith(` ${artistKey}`))
    ) {
      score = 70;
      matchReason = "Similar artist in library";
    }

    if (score > 0) {
      scored.push({
        id: artist.id,
        name: artist.name,
        trackCount: artist.trackCount,
        matchReason,
        score,
      });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.trackCount !== a.trackCount) return b.trackCount - a.trackCount;
    return a.name.localeCompare(b.name);
  });

  return scored.slice(0, limit).map(({ score: _score, ...rest }) => rest);
}

const TITLE_FEAT_EXTRACT_RE =
  /(?:[\(\[]\s*(?:feat\.?|ft\.?|featuring|with)\s+([^\)\]]+)[\)\]]|\s+(?:feat\.?|ft\.?|featuring)\s+([^\(\[]+))/gi;

/**
 * Returns true if a track's artist credit or featured-artist clause in its title
 * explicitly credits `artistName` as a collaborator or featured artist.
 * Uses exact normalized collaborator token matching (never loose substrings).
 */
export function trackCreditsArtist(
  artistName: string,
  trackArtistName: string,
  trackTitle?: string | null,
): boolean {
  const targetKey = normalizeArtistKey(artistName);
  if (!targetKey || targetKey === "unknown artist" || targetKey === "various artists") {
    return false;
  }

  // Strip surrounding parens/brackets around `feat.` clauses before splitting components
  const flattenedArtist = cleanArtistName(trackArtistName).replace(/[\(\)\[\]]/g, " ");
  for (const part of splitCollaboratorParts(flattenedArtist)) {
    const partKey = normalizeArtistKey(stripFeaturedArtists(part));
    if (partKey && partKey === targetKey) {
      return true;
    }
  }

  if (trackTitle) {
    TITLE_FEAT_EXTRACT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = TITLE_FEAT_EXTRACT_RE.exec(trackTitle)) !== null) {
      const featText = (match[1] ?? match[2] ?? "").trim();
      for (const part of splitCollaboratorParts(featText)) {
        const partKey = normalizeArtistKey(part);
        if (partKey && partKey === targetKey) {
          return true;
        }
      }
    }
    TITLE_FEAT_EXTRACT_RE.lastIndex = 0;
  }

  return false;
}
