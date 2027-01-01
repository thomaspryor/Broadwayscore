import { productionTitleKey } from '../../scripts/lib/production-title-key';

/**
 * Rows of the /box-office "This week" table. The public table lists open and
 * closed shows only; the Box Office v3 page (BRO-5007, unreleased) passes the
 * slugs that reported in the market week so shows still in previews (or not
 * yet marked open) appear too, and the table matches the week's show count.
 */
interface RowShow { slug: string; status: string }
interface RowGrosses { thisWeek?: { gross?: number | null } | null }

export function thisWeekRows<S extends RowShow, G extends RowGrosses>(
  shows: S[],
  grossesFor: (slug: string) => G | null | undefined,
  weekSlugs: ReadonlySet<string> | null = null,
): Array<{ show: S; grosses: G | null | undefined }> {
  return shows
    .filter((show) => (weekSlugs ? weekSlugs.has(show.slug) : show.status === 'open' || show.status === 'closed'))
    .map((show) => ({ show, grosses: grossesFor(show.slug) }))
    .filter((item) => item.grosses?.thisWeek?.gross)
    .sort((a, b) => (b.grosses?.thisWeek?.gross || 0) - (a.grosses?.thisWeek?.gross || 0));
}

interface AllTimeShow { slug: string; title: string }
interface AllTimeGrosses { allTime?: { gross?: number | null } | null }

/**
 * Rows of the /box-office "All-time leaders" table, highest cumulative gross
 * first. The source table has one row per title, but a title's row can sit on
 * two productions (Mamma Mia! 2001 and 2025, Chicago 1975 and 1996, BRO-5012);
 * each title is listed once. The app feed (src/lib/mobile-box-office.ts,
 * BRO-9116) calls this too, so the app list matches the page.
 */
export function allTimeLeaderRows<S extends AllTimeShow, G extends AllTimeGrosses>(
  shows: S[],
  grossesFor: (slug: string) => G | null | undefined,
  limit = 10,
): Array<{ show: S; grosses: G | null | undefined }> {
  const seen = new Set<string>();
  return shows
    .map((show) => ({ show, grosses: grossesFor(show.slug) }))
    .filter((item) => item.grosses?.allTime?.gross)
    .sort((a, b) => (b.grosses?.allTime?.gross || 0) - (a.grosses?.allTime?.gross || 0))
    .filter((item) => {
      const key = productionTitleKey(item.show.title);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, limit);
}
