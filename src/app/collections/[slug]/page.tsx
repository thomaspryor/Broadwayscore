import { notFound } from 'next/navigation';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllCollections, getCollection, getCollectionTally, getCalendarYearRank, isCollectionStillUpdating, type CollectionList, type CollectionTallyRow } from '@/lib/data-collections';
import { getShowById } from '@/lib/data-core';
import { ScoreBadge } from '@/components/show-cards';
import ShowImage from '@/components/ShowImage';
import { getOptimizedImageUrl } from '@/lib/images';
import Breadcrumb from '@/components/Breadcrumb';
import { BASE_URL, SITE_OG_IMAGE, generateBreadcrumbSchema } from '@/lib/seo';
import { formatShowDate } from '@/lib/date-utils';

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
    openGraph: { images: [SITE_OG_IMAGE], title, description, url, type: 'website' },
  };
}

const CATEGORY_LABEL: Record<string, string> = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway' };

function surname(critic: string) {
  const parts = critic.trim().split(/\s+/);
  return parts[parts.length - 1];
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

  // Competition rank by points: tied points share a number.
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
              <span>{tally.showCount} shows</span>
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
            <div className="mt-3 card overflow-x-auto">
              <table className="w-full border-collapse text-sm">
                <thead>
                  <tr className="border-b border-white/10 text-left align-bottom">
                    <th scope="col" className="sticky left-0 z-10 bg-surface-raised px-3 py-2 text-xs font-bold uppercase tracking-wider text-fg-muted">Show</th>
                    <th scope="col" className="px-2 py-2 text-center text-xs font-bold uppercase tracking-wider text-fg-muted"><span className="hidden sm:inline">Our score</span><span className="sm:hidden">Score</span></th>
                    {lists.map(l => (
                      <th key={l.id} scope="col" className="px-1.5 py-2 text-center font-normal">
                        <a href={l.url} target="_blank" rel="noopener noreferrer" title={`${l.critic}, ${l.outlet}`} className="group inline-flex flex-col items-center">
                          <span className="text-[10px] font-bold tracking-wider text-gray-200 uppercase group-hover:text-brand">{l.outletShort}</span>
                          <span className="text-[10px] text-fg-muted whitespace-nowrap">{surname(l.critic)}</span>
                        </a>
                      </th>
                    ))}
                    <th scope="col" className="px-3 py-2 text-right text-xs font-bold uppercase tracking-wider text-fg-muted">Points</th>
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
                        <th scope="row" className="sticky left-0 z-10 bg-surface-raised px-3 py-2 text-left font-normal">
                          <div className="flex items-center gap-2.5 min-w-[10rem] sm:min-w-[16rem] max-w-[12rem] sm:max-w-[22rem]">
                            <span className="w-5 shrink-0 text-right text-xs font-bold tabular-nums text-fg-muted">{place}</span>
                            <div className="w-10 h-10 shrink-0 overflow-hidden rounded bg-surface-overlay">
                              {show?.images && (
                                <ShowImage
                                  sizes="40px"
                                  sources={[
                                    show.images.thumbnail ? getOptimizedImageUrl(show.images.thumbnail, 'thumbnail') : null,
                                    show.images.poster ? getOptimizedImageUrl(show.images.poster, 'thumbnail') : null,
                                  ]}
                                  alt=""
                                  className="w-full h-full object-cover"
                                  fallback={<div className="w-full h-full bg-surface-overlay" />}
                                />
                              )}
                            </div>
                            <div className="min-w-0">
                              {show ? (
                                <Link href={`/show/${show.slug}`} className="block text-sm sm:text-base font-bold leading-tight text-white hover:text-brand transition-colors">{row.title}</Link>
                              ) : (
                                <span className="block text-sm sm:text-base font-bold leading-tight text-white">{row.title}</span>
                              )}
                              {yr && catLabel && (
                                <span className="mt-0.5 block text-[11px] leading-tight text-fg-muted">
                                  No. {yr.rank} of {yr.pool} {catLabel} {yr.year} openings
                                </span>
                              )}
                            </div>
                          </div>
                        </th>
                        <td className="px-2 py-2">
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
                        {lists.map(l => {
                          const named = l.id in row.ranks;
                          const rank = row.ranks[l.id];
                          return (
                            <td key={l.id} className="px-1.5 py-2 text-center">
                              {named ? (
                                rank != null ? (
                                  <span className="inline-flex h-6 min-w-[1.5rem] items-center justify-center rounded bg-brand px-1 text-xs font-extrabold tabular-nums text-gray-900" title={`No. ${rank} on ${l.critic}'s list`}>{rank}</span>
                                ) : (
                                  <span className="inline-block h-2.5 w-2.5 rounded-full bg-brand" title={`On ${l.critic}'s list`} aria-label={`On ${l.critic}'s list`} />
                                )
                              ) : (
                                <span className="text-white/15" aria-hidden="true">·</span>
                              )}
                            </td>
                          );
                        })}
                        <td className="px-3 py-2 text-right">
                          <span className="font-bold tabular-nums text-white">{fmtPoints(row.points)}</span>
                          <span className="block text-[11px] text-fg-muted whitespace-nowrap">{row.count} of {tally.listCount}</span>
                        </td>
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
              How the points work: on a ranked list, No. 1 earns 10 points, No. 2 earns 9, down to 1 point for No. 10 and below.
              A pick on an unranked list earns 5.5, the average, so a critic who doesn&rsquo;t rank neither helps nor hurts a show.
              Every list counts the same. Shows tied on points share a place; more lists breaks the tie in the order shown.
            </p>
            <p>
              Our score is our Critic Score, from every review we track, not from these lists.
              {year ? ` "No. 3 of 34 Broadway ${year} openings" ranks a show by that score against every show of the same kind that opened in calendar ${year} and has a score. Tied scores share a number.` : ''}
            </p>
          </div>
        </div>
      </main>
    </>
  );
}
