import { notFound } from 'next/navigation';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllCollections, getCollection, getCollectionTally, getCalendarYearRank, isCollectionStillUpdating, type CollectionList, type CollectionTallyRow } from '@/lib/data-collections';
import { getShowById, getAllShows } from '@/lib/data-core';
import { normalizeTitle } from '../../../../scripts/lib/collection-tally';
import SeenCount from '@/components/collections/SeenCount';
import SeenMark from '@/components/collections/SeenMark';
import { reviewsRemainingForScore } from '@/config/score-buckets';
import { scoreGateArg } from '@/config/scoring';
import { isOperaShow } from '@/lib/show-market';
import { ScoreBadge } from '@/components/show-cards';
import ShowImage from '@/components/ShowImage';
import { getOptimizedImageUrl } from '@/lib/images';
import Breadcrumb from '@/components/Breadcrumb';
import { BASE_URL, generateBreadcrumbSchema } from '@/lib/seo';
import { formatShowDate } from '@/lib/date-utils';
import { getOutletLogoUrl, getOutletConfig } from '@/config/outlet-logos';
import PosterPlaceholder from '@/components/show-cards/PosterPlaceholder';

const OWN_BEST_OF_YEARS = [2026];

export function generateStaticParams() {
  return getAllCollections().map(c => ({ slug: c.slug }));
}

export async function generateMetadata(props: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await props.params;
  const collection = getCollection(slug);
  if (!collection) return { title: 'Page Not Found' };
  const tally = getCollectionTally(collection);
  const leaders = tally.rows.slice(0, tally.tiedAtTop);
  const isCriticLists = collection.kind === 'critic-lists';
  const title = isCriticLists ? `${collection.title}: Critics' Year-End Lists, Tallied` : collection.title;
  let lead = '';
  if (leaders.length === 1) lead = ` Top of the tally: ${leaders[0].title}, on ${leaders[0].count} of ${tally.listCount} lists.`;
  else if (leaders.length > 1 && leaders.length <= 3) lead = ` Tied at the top: ${leaders.map(r => r.title).join(', ')}.`;
  const description = isCriticLists
    ? `${tally.listCount} critics' lists from ${tally.outletCount} publications, ${tally.showCount} shows.${lead}`
    : collection.description;
  const url = `${BASE_URL}/collections/${slug}`;
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: { title, description, url, type: 'website' },
    twitter: { card: 'summary_large_image', title, description },
  };
}

const CATEGORY_LABEL: Record<string, string> = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway' };

/** Column label: the critic's surname, or "Ryan +2" for a shared byline. */
function surname(critic: string) {
  const names = critic.split(/\s*(?:,|&|\band\b)\s*/i).filter(Boolean);
  const parts = (names[0] || critic).trim().split(/\s+/).filter(w => !/^(jr\.?|sr\.?|ii|iii|iv)$/i.test(w));
  const last = parts[parts.length - 1] || critic.trim();
  return names.length > 1 ? `${last} +${names.length - 1}` : last;
}

function OutletMark({ outlet, short, large = false }: { outlet: string; short: string; large?: boolean }) {
  const logo = getOutletLogoUrl(outlet);
  const cfg = getOutletConfig(outlet);
  const box = large ? 'w-9 h-9' : 'w-6 h-6';
  if (logo) {
    return (
      <span className={`${box} shrink-0 rounded-full bg-white flex items-center justify-center overflow-hidden`} aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logo} alt="" className={large ? 'w-6 h-6 object-contain' : 'w-4 h-4 object-contain'} loading="lazy" />
      </span>
    );
  }
  const abbrev = cfg?.abbrev || short.slice(0, 3);
  return (
    <span
      className={`${box} shrink-0 rounded-full flex items-center justify-center font-bold text-white leading-none ${large ? (abbrev.length > 2 ? 'text-[10px]' : 'text-xs') : abbrev.length > 2 ? 'text-[7px]' : 'text-[9px]'}`}
      style={{ backgroundColor: cfg?.color || '#374151' }}
      aria-hidden="true"
    >
      {abbrev}
    </span>
  );
}

function fmtPoints(n: number) {
  if (Number.isInteger(n)) return String(n);
  // Staff picks are worth 2.75, so a total can end in .25 or .75: keep two places then.
  return Math.round(n * 10) === n * 10 ? n.toFixed(1) : n.toFixed(2);
}

/** Column and card label: "Staff" for a staff list, else the critic's surname. */
function listLabel(l: CollectionList) {
  return l.staff ? 'Staff' : surname(l.critic);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** The site shows this show's Critic Score (the ScoreBadge minimum-review gate). */
function hasShownScore(s: ReturnType<typeof getAllShows>[number]) {
  return s.criticScore?.score != null
    && reviewsRemainingForScore(s.criticScore.reviewCount ?? 0, s.category, (s.criticScore.tier1Count ?? 0) + (s.criticScore.tier2Count ?? 0), scoreGateArg(s)) === 0;
}

export default async function CollectionPage(props: { params: Promise<{ slug: string }> }) {
  const { slug } = await props.params;
  const collection = getCollection(slug);
  if (!collection) notFound();

  const tally = getCollectionTally(collection);
  const lists: CollectionList[] = collection.lists;
  const updating = isCollectionStillUpdating(collection);
  const lastAdded = lists.map(l => l.addedAt).filter(Boolean).sort().pop();
  const year = Number(slug.match(/(\d{4})/)?.[1]) || undefined;
  const anyRanked = lists.some(l => l.ranked);
  const anyStaff = lists.some(l => l.staff);
  // Years with Broadway Scorecard's own Best of list (src/app/best-of-<year>).
  const ownBestOf = year && OWN_BEST_OF_YEARS.includes(year) ? `/best-of-${year}` : null;

  // Competition rank by points: tied points share a number.
  const maxPoints = Math.max(1, ...tally.rows.map(r => r.points));
  const placeOf = (row: CollectionTallyRow) => tally.rows.filter(r => r.points > row.points).length + 1;
  const leader = tally.rows[0];
  const leaderShow = leader?.showId ? getShowById(leader.showId) : undefined;
  // "New" tag on lists added in the last three days (the site rebuilds at least every 3 hours).
  const newSince = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);

  // Charts of our own (owner 2026-12-22: not Broadway Radar's plays/musicals split).
  // Opera is left out: the critics' theater lists don't cover it.
  const namedIds = new Set(tally.rows.map(r => r.showId).filter(Boolean) as string[]);
  const todayIso = new Date().toISOString().slice(0, 10);
  const yearShows = year
    ? getAllShows().filter(s => (s.category === 'broadway' || s.category === 'off-broadway') && s.openingDate?.startsWith(String(year)) && s.openingDate <= todayIso && !isOperaShow(s))
    : [];
  const firstListMonth = lists.map(l => l.publishedDate).filter(Boolean).sort()[0]?.slice(0, 7);
  const byMonth = MONTHS.map((label, i) => {
    const mm = String(i + 1).padStart(2, '0');
    const opened = yearShows.filter(s => s.openingDate!.slice(5, 7) === mm);
    const onLists = opened.filter(s => namedIds.has(s.id)).length;
    return { label, opened: opened.length, onLists, pct: opened.length ? onLists / opened.length : 0, mm };
  // Months after the first list came out are left off: most critics wrote before those shows opened.
  }).filter(m => m.opened > 0 && (!firstListMonth || `${year}-${m.mm}` < firstListMonth));
  const maxPct = Math.max(0.01, ...byMonth.map(m => m.pct));
  const halfOf = (ms: typeof byMonth) => {
    const opened = ms.reduce((a, m) => a + m.opened, 0);
    return { opened, rate: opened ? ms.reduce((a, m) => a + m.onLists, 0) / opened : 0 };
  };
  const h1 = halfOf(byMonth.filter(m => MONTHS.indexOf(m.label) < 6));
  const h2 = halfOf(byMonth.filter(m => MONTHS.indexOf(m.label) >= 6));
  // Compare halves only when each has enough openings to mean something.
  const halvesComparable = h1.opened >= 20 && h2.opened >= 20;
  const [firstHalf, secondHalf] = [h1.rate, h2.rate];
  // Bars scale to at least 50% so a 25% month doesn't fill the chart.
  const barScale = Math.max(0.5, maxPct);
  // Ten or more reviews: a 94 from three reviews is not "loved on opening".
  const wellReviewed = (s: ReturnType<typeof getAllShows>[number]) => hasShownScore(s) && (s.criticScore!.reviewCount ?? 0) >= 10;
  // Every title on every list, so a show a list named without a show-page match never reads "On no list".
  const namedTitles = new Set(tally.rows.map(r => normalizeTitle(r.title)));
  const yearIds = new Set(yearShows.map(s => s.id));
  const snubbed = yearShows
    .filter(s => !namedIds.has(s.id) && !namedTitles.has(normalizeTitle(s.title)) && wellReviewed(s) && (s.criticScore!.score as number) >= 80)
    // Opened before the first list came out, so the critics had the chance to name it.
    .filter(s => !firstListMonth || s.openingDate!.slice(0, 7) < firstListMonth)
    .sort((a, b) => (b.criticScore!.score as number) - (a.criticScore!.score as number)).slice(0, 5);
  const lateLove = tally.rows
    .map(r => ({ row: r, show: r.showId ? getShowById(r.showId) : undefined }))
    .filter(({ show }) => show && yearIds.has(show.id) && wellReviewed(show) && (show.criticScore!.score as number) < 70)
    .slice(0, 5);

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Collections', url: `${BASE_URL}/collections` },
    { name: collection.title, url: `${BASE_URL}/collections/${slug}` },
  ]);

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbSchema) }} />
      <main className="min-h-screen bg-surface">
        <div className="max-w-6xl mx-auto px-4 py-8 sm:py-10">
          <Breadcrumb className="mb-4" items={[
            { label: 'Home', href: '/' },
            { label: 'Collections', href: '/collections' },
            { label: collection.title },
          ]} />

          <div className="flex flex-col gap-6 sm:flex-row sm:items-start sm:justify-between">
          <header className="max-w-3xl">
            <h1 className="text-3xl sm:text-5xl font-extrabold tracking-tight text-white leading-none">{collection.title}</h1>
            {collection.kicker && (
              <p className="mt-2 text-sm sm:text-base font-bold uppercase tracking-wider text-brand">{collection.kicker}</p>
            )}
            <p className="mt-4 text-sm sm:text-base text-gray-300">{collection.description}</p>
            <div className="mt-4 inline-flex flex-wrap items-center gap-x-2 rounded-md bg-surface-raised px-3 py-2 text-sm font-bold text-white">
              <span>{tally.listCount} lists</span><span className="text-fg-muted">·</span>
              <span>{tally.outletCount} publications</span><span className="text-fg-muted">·</span>
              <span>{tally.showCount} {tally.showCount === 1 ? 'show' : 'shows'}</span>
            </div>
            {updating && (
              <p className="mt-2 text-xs text-fg-muted">
                Updated daily as new lists come out{lastAdded ? `. Last list added ${formatShowDate(lastAdded)}` : ''}.
              </p>
            )}
          </header>
          {leader && (
            <aside aria-label="Top of the tally" className="card shrink-0 overflow-hidden flex sm:w-[23rem]">
              <div className="relative w-28 sm:w-40 aspect-[2/3] shrink-0 bg-surface-overlay">
                {(() => {
                  const sources = leaderShow?.images
                    ? [leaderShow.images.poster ? getOptimizedImageUrl(leaderShow.images.poster, 'poster') : null, leaderShow.images.thumbnail ? getOptimizedImageUrl(leaderShow.images.thumbnail, 'thumbnail') : null]
                    : leader.image ? [leader.image] : [];
                  return sources.some(Boolean)
                    ? <ShowImage sizes="(max-width: 640px) 112px, 160px" sources={sources} alt={`${leader.title} poster`} className="absolute inset-0 w-full h-full object-cover" fallback={<PosterPlaceholder className="bg-surface-overlay" />} />
                    : <PosterPlaceholder className="bg-surface-overlay" />;
                })()}
                <span className="absolute left-0 top-0 bg-brand px-2 py-1 text-sm font-extrabold text-surface">No. 1</span>
              </div>
              <div className="p-3 sm:p-4 min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-fg-muted">{tally.tiedAtTop > 1 ? 'Tied at the top' : 'Top of the tally'}</p>
                {leaderShow ? (
                  <Link href={`/show/${leaderShow.slug}`} className="mt-1 block text-lg font-extrabold leading-tight text-white hover:text-brand transition-colors">{leader.title}</Link>
                ) : (
                  <p className="mt-1 text-lg font-extrabold leading-tight text-white">{leader.title}</p>
                )}
                <p className="mt-2 text-sm text-gray-300">
                  <span className="text-2xl font-extrabold tabular-nums text-brand">{fmtPoints(leader.points)}</span> pts
                </p>
                <p className="text-xs text-fg-muted">on {leader.count} of {tally.listCount} lists</p>
                {tally.tiedAtTop > 1 && (
                  <p className="mt-1 text-xs text-fg-muted">Level with {tally.rows.slice(1, tally.tiedAtTop).map(r => r.title).join(', ')}.</p>
                )}
              </div>
            </aside>
          )}
          </div>

          <nav aria-label="The lists in this tally" className="mt-4 -mx-4 px-4 pt-2 pb-1 overflow-x-auto sm:mx-0 sm:px-0 sm:overflow-visible">
            <ul className="flex gap-2 sm:grid sm:grid-cols-3 lg:grid-cols-4 sm:gap-3 w-max sm:w-auto">
              {lists.map(l => {
                const isNew = !!l.addedAt && l.addedAt >= newSince;
                return (
                  <li key={l.id} className="relative w-52 sm:w-auto">
                    <a href={l.url} target="_blank" rel="noopener noreferrer" className="card-interactive flex h-full items-center gap-2.5 p-2.5">
                      <OutletMark outlet={l.outlet} short={l.outletShort} large />
                      <span className="min-w-0">
                        <span className="block truncate text-sm font-bold text-white">{l.staff ? `${l.outlet} staff` : l.critic}</span>
                        <span className="block truncate text-xs text-fg-muted">{l.staff ? 'Staff picks, half weight' : l.outlet}</span>
                      </span>
                    </a>
                    {isNew && (
                      <span className="pointer-events-none absolute -right-1 -top-1.5 rounded bg-cta px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-white text-shadow-cta">New</span>
                    )}
                  </li>
                );
              })}
            </ul>
          </nav>

          <SeenCount
            showIds={[...namedIds]}
            unmatched={tally.rows.filter(r => !r.showId).length}
            topIds={tally.rows.filter(r => r.showId && placeOf(r) <= 10).map(r => r.showId as string)}
          />

          <section aria-labelledby="grid-title" className="mt-8">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="grid-title" className="text-lg font-bold text-white">Every show, every list</h2>
              <p className="text-xs text-fg-muted">
                {anyRanked ? 'A number is the show’s place on a ranked list; a dot is a pick on an unranked list.' : 'A dot is a pick.'}
                {anyStaff ? ' A ring is a staff pick (half weight).' : ''}
                <span className="sm:hidden"> Swipe the table sideways to see every list.</span>
              </p>
            </div>
            <div className="mt-3 card table-sticky-head">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-white/10 text-left align-bottom bg-surface-raised">
                    <th scope="col" className="sticky left-0 z-10 bg-surface-raised px-3 py-2 text-xs font-bold uppercase tracking-wider text-fg-muted">Show</th>
                    <th scope="col" className="px-3 py-2 text-left text-[10px] sm:text-xs font-bold uppercase tracking-wider text-fg-muted leading-tight">Year-End<br />Points</th>
                    {lists.map(l => (
                      <th key={l.id} scope="col" className="px-1.5 py-2 text-center font-normal">
                        <a href={l.url} target="_blank" rel="noopener noreferrer" title={`${l.critic}, ${l.outlet}`} className="group inline-flex flex-col items-center">
                          <OutletMark outlet={l.outlet} short={l.outletShort} />
                          <span className="mt-1 text-[10px] font-semibold text-gray-300 whitespace-nowrap group-hover:text-brand">{listLabel(l)}</span>
                          <span className="sr-only">{l.outlet}</span>
                        </a>
                      </th>
                    ))}
                    <th scope="col" className="px-2 py-2 text-center text-[10px] sm:text-xs font-bold uppercase tracking-wider text-fg-muted leading-tight">Critic<br />Score</th>
                    {year ? <th scope="col" className="px-2 py-2 text-center text-[10px] sm:text-xs font-bold uppercase tracking-wider text-fg-muted leading-tight">{year} Score<br />Rank</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {tally.rows.map(row => {
                    const show = row.showId ? getShowById(row.showId) : undefined;
                    const cs = show?.criticScore;
                    const yr = show && year ? getCalendarYearRank(show.id, year) : undefined;
                    const catLabel = yr ? CATEGORY_LABEL[yr.category] : undefined;
                    const place = placeOf(row);
                    return (
                      <tr key={row.key} className="border-b border-white/5 last:border-0">
                        <th scope="row" className="sticky left-0 z-10 bg-surface-raised px-2 sm:px-3 py-1.5 sm:py-2 text-left font-normal">
                          <div className="flex items-center gap-2 sm:gap-2.5 w-[9.5rem] sm:w-auto sm:min-w-[16rem] sm:max-w-[22rem]">
                            <span className="w-4 sm:w-5 shrink-0 text-right text-xs font-bold tabular-nums text-fg-muted">{place}</span>
                            <div className="w-8 h-8 sm:w-10 sm:h-10 shrink-0 overflow-hidden rounded bg-surface-overlay">
                              {(() => {
                                // Show page image first, then list art the finder saved, then the shared placeholder.
                                const sources = show?.images
                                  ? [
                                      show.images.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
                                      show.images.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
                                    ]
                                  : row.image ? [row.image] : [];
                                return sources.some(Boolean)
                                  ? <ShowImage sizes="40px" sources={sources} alt="" className="w-full h-full object-cover" fallback={<PosterPlaceholder className="bg-surface-overlay" />} />
                                  : <PosterPlaceholder className="bg-surface-overlay" />;
                              })()}
                            </div>
                            <div className="min-w-0">
                              {show ? (
                                <Link href={`/show/${show.slug}`} className="flex items-center text-[13px] sm:text-base font-bold leading-snug text-white hover:text-brand transition-colors"><span className="line-clamp-2 break-words">{row.title}</span><SeenMark showId={show.id} /></Link>
                              ) : (
                                <span className="text-[13px] sm:text-base font-bold leading-snug text-white line-clamp-2 break-words">{row.title}</span>
                              )}
                            </div>
                          </div>
                        </th>
                        <td className="px-3 py-1.5 sm:py-2">
                          <div className="w-[5.5rem] sm:w-28">
                            <div className="flex items-baseline gap-1">
                              <span className="text-lg sm:text-xl font-extrabold tabular-nums text-brand leading-none">{fmtPoints(row.points)}</span>
                              <span className="text-[10px] text-fg-muted">pts</span>
                            </div>
                            <div className="mt-1 h-1.5 rounded-full bg-surface-overlay overflow-hidden" aria-hidden="true">
                              <div className="h-full rounded-full bg-brand/80" style={{ width: `${(row.points / maxPoints) * 100}%` }} />
                            </div>
                            <span className="mt-0.5 block text-[10px] text-fg-muted whitespace-nowrap">on {row.count} of {tally.listCount} lists</span>
                          </div>
                        </td>
                        {lists.map(l => {
                          const named = l.id in row.ranks;
                          const rank = row.ranks[l.id];
                          return (
                            <td key={l.id} className="px-1.5 py-1.5 sm:py-2 text-center">
                              {named ? (
                                rank != null ? (
                                  <span className="inline-flex h-6 min-w-[1.5rem] items-center justify-center rounded bg-cta px-1 text-xs font-extrabold tabular-nums text-white text-shadow-cta" title={`No. ${rank} on ${l.critic}'s list`}>{rank}</span>
                                ) : l.staff ? (
                                  <span role="img" className="inline-block h-2.5 w-2.5 rounded-full border-2 border-brand" title={`A ${l.outlet} staff pick`} aria-label={`A ${l.outlet} staff pick`} />
                                ) : (
                                  <span role="img" className="inline-block h-2.5 w-2.5 rounded-full bg-brand" title={`On ${l.critic}'s list`} aria-label={`On ${l.critic}'s list`} />
                                )
                              ) : (
                                <span className="text-white/15" aria-hidden="true">·</span>
                              )}
                            </td>
                          );
                        })}
                        <td className="px-2 py-1.5 sm:py-2">
                          <div className="flex justify-center">
                            <ScoreBadge
                              size="xs"
                              score={cs?.score ?? null}
                              reviewCount={cs ? cs.reviewCount : undefined}
                              category={show?.category}
                              tier1And2Count={cs ? (cs.tier1Count ?? 0) + (cs.tier2Count ?? 0) : undefined}
                            />
                          </div>
                        </td>
                        {year ? (
                          <td className="px-2 py-1.5 sm:py-2 text-center whitespace-nowrap" title={yr && catLabel ? `No. ${yr.rank} of ${yr.pool} ${catLabel} ${yr.pool === 1 ? 'show' : 'shows'} that opened in ${yr.year}, by Critic Score` : undefined}>
                            {yr && catLabel ? (
                              <>
                                <span className="block font-bold tabular-nums text-white">#{yr.rank}</span>
                                <span className="block text-[10px] text-fg-muted whitespace-nowrap">of {yr.pool} {catLabel === 'Off-Broadway' ? 'Off\u00a0BW' : 'BW'}</span>
                              </>
                            ) : (
                              <span className="text-white/25" aria-label="Not ranked">–</span>
                            )}
                          </td>
                        ) : null}
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          {byMonth.length >= 3 && (
            <section className="mt-10" aria-labelledby="by-month">
              <h2 id="by-month" className="text-lg font-bold text-white">Does opening late help?</h2>
              <p className="mt-1 max-w-3xl text-sm text-gray-300">
                Share of each month&rsquo;s New York openings (Broadway and Off-Broadway) that made at least one list. Openings after the first list came out are left off.
                {!halvesComparable
                  ? ''
                  : secondHalf > firstHalf * 1.2
                  ? ` Shows that opened from July on made the lists ${Math.round(secondHalf * 100)}% of the time, against ${Math.round(firstHalf * 100)}% for the first half of the year.`
                  : firstHalf > secondHalf * 1.2
                    ? ` This year the spring did better: ${Math.round(firstHalf * 100)}% of first-half openings made a list, against ${Math.round(secondHalf * 100)}% from July on.`
                    : ` Early and late openings did about as well (${Math.round(firstHalf * 100)}% and ${Math.round(secondHalf * 100)}%).`}
              </p>
              <div className="card mt-3 p-4">
                <div className="flex h-40 items-end gap-1.5 sm:gap-3" role="img" aria-label={byMonth.map(m => `${m.label}: ${m.onLists} of ${m.opened}`).join('; ')}>
                  {byMonth.map(m => (
                    <div key={m.label} className="flex h-full flex-1 flex-col items-center justify-end">
                      <span className="mb-1 text-[10px] sm:text-xs font-bold tabular-nums text-white">{Math.round(m.pct * 100)}%</span>
                      <div className="w-full max-w-[2.5rem] rounded-t bg-brand/80" style={{ height: `${Math.max(2, (m.pct / barScale) * 100)}%` }} />
                    </div>
                  ))}
                </div>
                <div className="mt-1 flex gap-1.5 sm:gap-3 border-t border-white/10 pt-1">
                  {byMonth.map(m => (
                    <div key={m.label} className="flex-1 text-center">
                      <span className="block text-[10px] sm:text-xs font-semibold text-gray-300">{m.label}</span>
                      <span className="block text-[10px] sm:text-xs tabular-nums text-gray-300">{m.onLists}/{m.opened}</span>
                    </div>
                  ))}
                </div>
              </div>
            </section>
          )}

          {(snubbed.length > 0 || lateLove.length > 0) && (
            <section className="mt-10" aria-labelledby="reviews-vs-lists">
              <h2 id="reviews-vs-lists" className="text-lg font-bold text-white">Reviews vs. the year-end lists</h2>
              <p className="mt-1 max-w-3xl text-sm text-gray-300">Where the critics&rsquo; year-end picks part ways with our Critic Score, built from every review we track. Only shows with 10 or more reviews.</p>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                {[
                  { key: 'snub', title: 'Loved on opening, left off every list', items: snubbed.map(s => ({ show: s, note: 'On no list' })) },
                  { key: 'late', title: 'Mixed reviews, but on the lists', items: lateLove.map(({ row, show }) => ({ show: show!, note: `${fmtPoints(row.points)} pts on ${row.count} ${row.count === 1 ? 'list' : 'lists'}` })) },
                ].filter(g => g.items.length).map(g => (
                  <div key={g.key} className="card p-4">
                    <h3 className="text-sm font-bold text-white">{g.title}</h3>
                    <ul className="mt-2 divide-y divide-white/5">
                      {g.items.map(({ show, note }) => (
                        <li key={show.id} className="flex items-center gap-3 py-2">
                          <ScoreBadge size="xs" score={show.criticScore?.score ?? null} reviewCount={show.criticScore?.reviewCount} category={show.category} tier1And2Count={(show.criticScore?.tier1Count ?? 0) + (show.criticScore?.tier2Count ?? 0)} />
                          <span className="min-w-0 flex-1">
                            <Link href={`/show/${show.slug}`} className="block truncate text-sm font-bold text-white hover:text-brand transition-colors">{show.title}</Link>
                            <span className="block text-xs text-fg-muted">{(show.category && CATEGORY_LABEL[show.category]) || ''} · {note}</span>
                          </span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            </section>
          )}

          <section className="mt-10" aria-labelledby="the-lists">
            <h2 id="the-lists" className="text-lg font-bold text-white">The lists</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {lists.map(l => (
                <article key={l.id} className="card p-4">
                  <p className="text-sm font-bold text-white">{l.staff ? `${l.outlet} staff` : l.critic}</p>
                  <p className="mt-0.5 text-xs text-fg-muted">
                    {l.outlet}{l.publishedDate ? `, ${formatShowDate(l.publishedDate)}` : ''}
                  </p>
                  {l.staff && <p className="mt-1 text-xs text-fg-muted">Each pick is one staff member&rsquo;s choice, so it counts half.</p>}
                  <ol className={`mt-2 space-y-0.5 text-sm text-gray-300 ${l.ranked ? 'list-decimal' : 'list-disc'} pl-5`}>
                    {l.entries.map(e => {
                      const show = e.showId ? getShowById(e.showId) : undefined;
                      return (
                        <li key={e.title}>
                          {show ? <Link href={`/show/${show.slug}`} className="hover:text-brand transition-colors">{e.title}</Link> : e.title}
                        </li>
                      );
                    })}
                  </ol>
                  <a href={l.url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-xs text-brand hover:underline">
                    Read the list at {l.outlet} ↗
                  </a>
                </article>
              ))}
            </div>
          </section>

          <div className="mt-8 max-w-3xl space-y-2 text-xs text-fg-muted">
            <p>
              How Year-End Points work: on a ranked list, No. 1 earns 10 points, No. 2 earns 9, down to 1 point for No. 10 and below.
              A pick on an unranked list earns 5.5, the average, so a critic who doesn&rsquo;t rank neither helps nor hurts a show.
              Every critic&rsquo;s list counts the same. A staff list (one outlet&rsquo;s team, each pick from a different staff member) earns half that, 2.75 a pick.
              Shows tied on points share a place; more lists breaks the tie in the order shown.
            </p>
            <p>
              Critic Score is our score from every review we track, not from these lists.
              {year ? ` ${year} Rank places a show by its Critic Score among every show of the same kind (Broadway or Off-Broadway) that opened in calendar ${year} and has a score. "#3 of 34 BW" means third of 34 Broadway openings; "Off BW" is Off-Broadway. Tied scores share a number.` : ''}
            </p>
            {ownBestOf && (
              <p>
                Want our own picks? <Link href={ownBestOf} className="text-brand underline underline-offset-2">Broadway Scorecard&rsquo;s Best of {year}</Link> ranks the year by Critic Score and audience ratings.
              </p>
            )}
          </div>
        </div>
      </main>
    </>
  );
}
