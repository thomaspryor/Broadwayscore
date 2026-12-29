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

type Rush = { platform?: string | null; location?: string | null } | null | undefined;

/** Sold at the theater's own window: a place is given, or no online seller is. */
export const rushAtBoxOffice = (rush: Rush) => !!rush && (!!rush.location?.trim() || !rush.platform);

export const rushHeading = (rush: Rush) => (rushAtBoxOffice(rush) ? 'Box Office Rush' : 'Rush Tickets');

// Where a rush is bought, as the rush tables print it. An online-only rush names its
// seller, and one seller is never printed twice.
export function rushSellers(data: { rush?: Rush; digitalRush?: Rush; studentRush?: unknown }) {
  const general = !data.rush ? null : rushAtBoxOffice(data.rush) ? 'Box Office' : data.rush.platform!;
  const digital = data.digitalRush ? data.digitalRush.platform || 'Digital' : null;
  return {
    general,
    digital: digital === general ? null : digital,
    phone: general || digital || (data.studentRush ? 'Student' : null),
  };
}
