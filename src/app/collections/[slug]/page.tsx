import { notFound } from 'next/navigation';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllCollections, getCollection, getCollectionTally, getCalendarYearRank, isCollectionStillUpdating, type CollectionList, type CollectionTallyRow } from '@/lib/data-collections';
import { getShowById } from '@/lib/data-core';
import { ScoreBadge } from '@/components/show-cards';
import ShowImage from '@/components/ShowImage';
import { getOptimizedImageUrl } from '@/lib/images';
import Breadcrumb from '@/components/Breadcrumb';
import { BASE_URL, generateBreadcrumbSchema } from '@/lib/seo';
import { formatShowDate } from '@/lib/date-utils';
import { getOutletLogoUrl, getOutletConfig } from '@/config/outlet-logos';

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

function OutletMark({ outlet, short }: { outlet: string; short: string }) {
  const logo = getOutletLogoUrl(outlet);
  const cfg = getOutletConfig(outlet);
  if (logo) {
    return (
      <span className="w-6 h-6 rounded-full bg-white flex items-center justify-center overflow-hidden" aria-hidden="true">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logo} alt="" className="w-4 h-4 object-contain" loading="lazy" />
      </span>
    );
  }
  const abbrev = cfg?.abbrev || short.slice(0, 3);
  return (
    <span
      className={`w-6 h-6 rounded-full flex items-center justify-center font-bold text-white leading-none ${abbrev.length > 2 ? 'text-[7px]' : 'text-[9px]'}`}
      style={{ backgroundColor: cfg?.color || '#374151' }}
      aria-hidden="true"
    >
      {abbrev}
    </span>
  );
}

function fmtPoints(n: number) {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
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
  // Years with Broadway Scorecard's own Best of list (src/app/best-of-<year>).
  const ownBestOf = year && OWN_BEST_OF_YEARS.includes(year) ? `/best-of-${year}` : null;

  // Competition rank by points: tied points share a number.
  const maxPoints = Math.max(1, ...tally.rows.map(r => r.points));
  const placeOf = (row: CollectionTallyRow) => tally.rows.filter(r => r.points > row.points).length + 1;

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

          <section aria-labelledby="grid-title" className="mt-8">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="grid-title" className="text-lg font-bold text-white">Every show, every list</h2>
              <p className="text-xs text-fg-muted">
                {anyRanked ? 'A number is the show’s place on a ranked list; a dot is a pick on an unranked list.' : 'A dot is a pick.'}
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
                          <span className="mt-1 text-[10px] font-semibold text-gray-300 whitespace-nowrap group-hover:text-brand">{surname(l.critic)}</span>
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
                                // Last resort when neither a show page nor saved list art has an image: the title's first letter.
                                const initial = (
                                  <div className="w-full h-full flex items-center justify-center text-sm sm:text-base font-bold text-fg-muted" aria-hidden="true">
                                    {row.title.replace(/^(the|a|an)\s+/i, '').charAt(0).toUpperCase()}
                                  </div>
                                );
                                const sources = show?.images
                                  ? [
                                      show.images.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
                                      show.images.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
                                    ]
                                  : row.image ? [row.image] : [];
                                return sources.some(Boolean)
                                  ? <ShowImage sizes="40px" sources={sources} alt="" className="w-full h-full object-cover" fallback={initial} />
                                  : initial;
                              })()}
                            </div>
                            <div className="min-w-0">
                              {show ? (
                                <Link href={`/show/${show.slug}`} className="flex items-center text-[13px] sm:text-base font-bold leading-snug text-white hover:text-brand transition-colors"><span className="line-clamp-2 break-words">{row.title}</span></Link>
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
                                ) : (
                                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-brand" title={`On ${l.critic}'s list`} aria-label={`On ${l.critic}'s list`} />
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

          <section className="mt-10" aria-labelledby="the-lists">
            <h2 id="the-lists" className="text-lg font-bold text-white">The lists</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {lists.map(l => (
                <article key={l.id} className="card p-4">
                  <p className="text-sm font-bold text-white">{l.critic}</p>
                  <p className="mt-0.5 text-xs text-fg-muted">
                    {l.outlet}{l.publishedDate ? `, ${formatShowDate(l.publishedDate)}` : ''}
                  </p>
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
              Every list counts the same. Shows tied on points share a place; more lists breaks the tie in the order shown.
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
