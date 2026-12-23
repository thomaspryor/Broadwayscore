/** Same as COVER_REVISION in scripts/lib/video-cover-variants.js. */
const COVER_REVISION = 'a';

/**
 * `/images/video-reviews/sm/<name>.<hash><revision>.webp` for a saved cover, or
 * undefined. Mirrors coverNameFor in scripts/lib/video-cover-variants.js. Kept
 * free of data imports so its test runs without the live image manifest.
 */
export function videoCoverUrl(
  thumbnail: string | undefined | null,
  version: (p: string) => string,
  exists: (p: string) => boolean,
): string | undefined {
  const m = thumbnail ? /^(\/images\/video-reviews)\/([^/?#]+)\.(?:jpe?g|png|webp)\?v=([0-9a-f]{8})$/i.exec(version(thumbnail)) : null;
  if (!m) return undefined;
  const cover = `${m[1]}/sm/${m[2]}.${m[3]}${COVER_REVISION}.webp`;
  return exists(cover) ? cover : undefined;
}
