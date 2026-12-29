import type { ComputedShow, CriticScoreResult } from '@/lib/engine';

type TicketShow = Pick<ComputedShow, 'id' | 'slug' | 'title' | 'status' | 'venue' | 'officialUrl' | 'images'> & {
  criticScore: Pick<CriticScoreResult, 'score' | 'reviewCount'> | null;
};

// A client component serializes the full object it receives, including individual
// reviews. Keep the original show for server cards and project only at the table.
export function ticketTableShow(show: TicketShow, kind: 'lottery' | 'rush' | 'standing-room') {
  const { id, slug, title, status, criticScore } = show;
  const thumbnail = show.images?.thumbnail || show.images?.poster;
  const row = {
    ...(thumbnail && { thumbnail }),
    id,
    slug,
    title,
    status,
    criticScore: criticScore == null ? criticScore : {
      score: criticScore.score,
      reviewCount: criticScore.reviewCount,
    },
  };
  if (kind === 'lottery') return row;
  if (kind === 'rush') return { ...row, officialUrl: show.officialUrl };
  return { ...row, officialUrl: show.officialUrl, venue: show.venue };
}

type BoxOfficeShow = Pick<ComputedShow, 'slug' | 'title' | 'status' | 'images'>;

// Both the main tables and the optional market view use the same image fallbacks.
export function boxOfficeTableRow<G>({ show, grosses }: { show: BoxOfficeShow; grosses: G }) {
  const { slug, title, status, images } = show;
  return {
    show: {
      slug,
      title,
      status,
      images: images && { poster: images.poster, thumbnail: images.thumbnail, hero: images.hero },
    },
    grosses,
  };
}
