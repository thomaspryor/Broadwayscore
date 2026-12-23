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
  publishedAt?: string;
}

const { _meta, ...showReviews } = videoReviewsData;
const reviews = showReviews as unknown as Record<string, VideoReview[]>;

/** `/images/video-reviews/sm/<name>.<hash>.webp` for a saved cover, or undefined. Mirrors coverNameFor in scripts/lib/video-cover-variants.js. */
export function videoCoverUrl(
  thumbnail: string | undefined | null,
  version: (p: string) => string = versionedImagePath,
  exists: (p: string) => boolean = siteImageExists,
): string | undefined {
  const m = thumbnail ? /^(\/images\/video-reviews)\/([^/?#]+)\.(?:jpe?g|png|webp)\?v=([0-9a-f]{8})$/i.exec(version(thumbnail)) : null;
  if (!m) return undefined;
  const cover = `${m[1]}/sm/${m[2]}.${m[3]}.webp`;
  return exists(cover) ? cover : undefined;
}

export function getVideoReviews(showId: string): VideoReview[] {
  // The shelf's slot is 112-128px wide, so it gets the slot-sized copy when one has been made (BRO-9800).
  return (reviews[showId] || []).map((r) => ({ ...r, thumbnail: videoCoverUrl(r.thumbnail) ?? r.thumbnail }));
}
