"use client";

// Thin <video> wrapper shared by the Files/deliverables views so local and remote
// playback look the same: controls, metadata-only preload (no full download just to
// show the player) and an optional poster image (e.g. a manifest "thumbnail" deliverable).
export function VideoPlayer({
  src,
  poster,
  className,
  onError,
}: {
  src: string;
  poster?: string | null;
  className?: string;
  /** The browser couldn't load or decode it (e.g. a HEVC/ProRes .mov). */
  onError?: () => void;
}) {
  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <video
      controls
      preload="metadata"
      poster={poster ?? undefined}
      src={src}
      onError={onError}
      className={className ?? "max-h-80 w-full rounded-md bg-black"}
    />
  );
}
