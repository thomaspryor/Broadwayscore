import videoReviewsData from '@/../data/video-reviews.json';
import { siteImageExists, versionedImagePath } from './versioned-image-path';
import { videoCoverUrl } from './video-cover-url';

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

export function getVideoReviews(showId: string): VideoReview[] {
  return (reviews[showId] || []).map((r) => {
    // Versioned too: a replaced video keeps the same file name, and images are cached for a year.
    const thumbnail = versionedImagePath(r.thumbnail);
    const cover = videoCoverUrl(r.thumbnail, versionedImagePath, siteImageExists);
    return cover ? { ...r, thumbnail, cover } : { ...r, thumbnail };
  });
}
