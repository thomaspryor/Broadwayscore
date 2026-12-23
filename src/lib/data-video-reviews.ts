import videoReviewsData from '@/../data/video-reviews.json';
import { siteImageExists, versionedImagePath } from './versioned-image-path';

export interface VideoReview {
  creatorName: string;
  creatorId?: string;      // video-creators.json id = /video-critics/{creatorId}
  handle: string;
  platform: 'tiktok' | 'youtube' | 'instagram';
  videoUrl: string;
  score: number;
  views: string | null;
  bucket?: string;
  confidence?: string;
  reasoning?: string;
  keyQuote?: string;
  thumbnail?: string;
  /** Slot-sized copy of `thumbnail`, when one has been made (BRO-9800). */
  cover?: string;
  publishedAt?: string;
}

const { _meta, ...showReviews } = videoReviewsData;
const reviews = showReviews as unknown as Record<string, VideoReview[]>;

/** Same as COVER_REVISION in scripts/lib/video-cover-variants.js. */
const COVER_REVISION = 'a';

/** `/images/video-reviews/sm/<name>.<hash><revision>.webp` for a saved cover, or undefined. Mirrors coverNameFor in scripts/lib/video-cover-variants.js. */
export function videoCoverUrl(
  thumbnail: string | undefined | null,
  version: (p: string) => string = versionedImagePath,
  exists: (p: string) => boolean = siteImageExists,
): string | undefined {
  const m = thumbnail ? /^(\/images\/video-reviews)\/([^/?#]+)\.(?:jpe?g|png|webp)\?v=([0-9a-f]{8})$/i.exec(version(thumbnail)) : null;
  if (!m) return undefined;
  const cover = `${m[1]}/sm/${m[2]}.${m[3]}${COVER_REVISION}.webp`;
  return exists(cover) ? cover : undefined;
}

export function getVideoReviews(showId: string): VideoReview[] {
  return (reviews[showId] || []).map((r) => {
    // Versioned too: a replaced video keeps the same file name, and images are cached for a year.
    const thumbnail = versionedImagePath(r.thumbnail);
    const cover = videoCoverUrl(r.thumbnail);
    return cover ? { ...r, thumbnail, cover } : { ...r, thumbnail };
  });
}
