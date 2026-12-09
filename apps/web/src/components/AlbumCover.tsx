import { useEffect, useState } from "react";
import { Disc3 } from "lucide-react";
import { getAlbumCoverUrl, getExternalCoverUrl } from "../api/client";

interface AlbumCoverProps {
  albumId?: number | null;
  coverHash?: string | null;
  artistName?: string | null;
  albumTitle?: string | null;
  trackTitle?: string | null;
  alt: string;
  className?: string;
  iconClassName?: string;
}

/**
 * Renders cached album artwork from /api/albums/:id/cover (for local library albums)
 * or /api/media/cover-lookup (for unowned Recap/Home items via cached Deezer lookup),
 * always maintaining a consistent square slot with a vinyl disc placeholder while loading
 * or when no artwork is available.
 */
export function AlbumCover({
  albumId,
  coverHash,
  artistName,
  albumTitle,
  trackTitle,
  alt,
  className = "aspect-square w-full rounded-lg",
  iconClassName = "h-10 w-10",
}: AlbumCoverProps) {
  const localSrc =
    albumId != null
      ? coverHash === undefined
        ? `/api/albums/${albumId}/cover`
        : getAlbumCoverUrl(albumId, coverHash)
      : null;

  const fallbackExternalSrc = getExternalCoverUrl({
    artistName,
    albumTitle,
    trackTitle,
  });

  const [useExternalFallback, setUseExternalFallback] = useState(false);
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const src =
    localSrc && !useExternalFallback
      ? localSrc
      : fallbackExternalSrc;

  useEffect(() => {
    setUseExternalFallback(false);
    setFailed(false);
    setLoaded(false);
  }, [localSrc, fallbackExternalSrc]);

  if (!src || failed) {
    return (
      <div
        className={`flex items-center justify-center bg-gradient-to-br from-zinc-800 to-zinc-900 text-zinc-600 ring-1 ring-inset ring-zinc-700/50 ${className}`}
      >
        <Disc3 className={iconClassName} />
      </div>
    );
  }

  return (
    <div
      className={`relative overflow-hidden bg-gradient-to-br from-zinc-800 to-zinc-900 ring-1 ring-inset ring-zinc-800 ${className}`}
    >
      {!loaded && (
        <div className="absolute inset-0 flex items-center justify-center text-zinc-600">
          <Disc3 className={iconClassName} />
        </div>
      )}
      <img
        src={src}
        alt={alt}
        loading="lazy"
        onLoad={() => setLoaded(true)}
        onError={() => {
          if (localSrc && !useExternalFallback && fallbackExternalSrc) {
            setUseExternalFallback(true);
            setLoaded(false);
          } else {
            setFailed(true);
          }
        }}
        className={`h-full w-full object-cover transition-opacity duration-200 ${
          loaded ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  );
}
