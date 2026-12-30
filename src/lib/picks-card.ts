import type { ShowCardShow } from '@/components/show-cards/types';
import { getAudienceGrade } from '@/lib/audience-grade-utils';
import type { PickShow } from '@/lib/picks';

/** A pick as the shared show cards take it, so "Picked for you" looks like every other show list (BRO-10298). */
export const pickAsCard = (s: PickShow): ShowCardShow => ({
  id: s.id, slug: s.slug, title: s.title, venue: s.venue, type: s.type, status: s.status, category: s.category, genre: s.genre,
  isRevival: s.revival === true, offOffBroadway: s.offOff === true, isOffWestEnd: s.category === 'off-west-end',
  openingDate: s.openingDate ?? '', closingDate: s.closingDate, closingExtensionCount: s.closingExtensionCount,
  images: { poster: s.poster, thumbnail: s.thumbnail },
  criticScore: { score: s.score, reviewCount: s.reviewCount, tier1Count: s.t12, tier2Count: 0 },
  audienceCombinedScore: s.audience ?? null,
  audienceGrade: s.audience == null ? null : getAudienceGrade(s.audience),
});
