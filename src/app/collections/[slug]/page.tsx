import { notFound } from 'next/navigation';
import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllCollections, getCollection, getCollectionTally, isCollectionStillUpdating, type CollectionList, type CollectionTallyRow } from '@/lib/data-collections';
import { getShowById } from '@/lib/data-core';
import { createShowSerializer } from '@/lib/serialize-show';
import { ShowListCard } from '@/components/show-cards';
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
  if (leaders.length === 1) lead = ` The most-named show: ${leaders[0].title}, on ${leaders[0].count} of ${tally.listCount} lists.`;
  else if (leaders.length > 1 && leaders.length <= 3) lead = ` Tied for most named: ${leaders.map(r => r.title).join(', ')}, each on ${leaders[0].count} of ${tally.listCount} lists.`;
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

function OutletChip({ label }: { label: string }) {
  return (
    <span className="inline-flex items-center justify-center min-w-[2.75rem] px-1.5 py-0.5 rounded border border-white/25 text-[10px] font-bold tracking-wider text-gray-200 uppercase">
      {label}
    </span>
  );
}

function listsNaming(row: CollectionTallyRow, lists: CollectionList[]) {
  return row.listIds.map(id => lists.find(l => l.id === id)).filter((l): l is CollectionList => !!l);
}

/** One chip per publication: two Vulture critics read "VULT ×2", not "VULT VULT". */
function outletCounts(lists: CollectionList[]): [string, number][] {
  const m = new Map<string, number>();
  for (const l of lists) m.set(l.outletShort, (m.get(l.outletShort) ?? 0) + 1);
  return [...m.entries()];
}

export default async function CollectionPage(props: { params: Promise<{ slug: string }> }) {
  const { slug } = await props.params;
  const collection = getCollection(slug);
  if (!collection) notFound();

  const tally = getCollectionTally(collection);
  const serialize = createShowSerializer();
  const showFor = (row: CollectionTallyRow) => (row.showId ? getShowById(row.showId) : undefined);
  const updating = isCollectionStillUpdating(collection);
  const lastAdded = collection.lists.map(l => l.addedAt).filter(Boolean).sort().pop();

  // A clear No. 1 gets the hero; a tie for the most lists crowns nobody and
  // the tied shows lead the grouped list instead (ship-check, BRO-9163).
  const top = tally.tiedAtTop === 1 ? tally.rows[0] : undefined;
  const topShow = top ? showFor(top) : undefined;

  // Group by how many lists named the show: "Named on 4 lists", "on 3", ...
  const groups: { count: number; rows: CollectionTallyRow[] }[] = [];
  for (const row of tally.rows.slice(top ? 1 : 0)) {
    const g = groups.find(x => x.count === row.count);
    if (g) g.rows.push(row);
    else groups.push({ count: row.count, rows: [row] });
  }

  const breadcrumbSchema = generateBreadcrumbSchema([
    { name: 'Home', url: BASE_URL },
    { name: 'Collections', url: `${BASE_URL}/collections` },
    { name: collection.title, url: `${BASE_URL}/collections/${slug}` },
  ]);

  const namedBy = (row: CollectionTallyRow) => (
    <div className="mt-1.5 sm:mt-2">
      <p className="text-xs sm:text-sm text-gray-300">
        On <span className="font-semibold text-white">{row.count} of {tally.listCount}</span> lists
      </p>
      <div className="mt-1 flex flex-wrap gap-1">
        {outletCounts(listsNaming(row, collection.lists)).map(([label, n]) => (
          <OutletChip key={label} label={n > 1 ? `${label} \u00d7${n}` : label} />
        ))}
      </div>
    </div>
  );

  return (
    <>
      <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbSchema) }} />
      <main className="min-h-screen bg-surface">
        <div className="max-w-3xl mx-auto px-4 py-8 sm:py-10">
          <Breadcrumb className="mb-4" items={[
            { label: 'Home', href: '/' },
            { label: 'Collections', href: '/collections' },
            { label: collection.title },
          ]} />

          <header>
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

          {top && (
            <section aria-labelledby="no1" className="mt-8 card-premium p-4 sm:p-6">
              <div className="flex gap-4 sm:gap-6">
                {topShow?.images && (
                  <Link href={`/show/${topShow.slug}`} className="shrink-0 w-24 sm:w-36 aspect-[2/3] overflow-hidden rounded-md bg-surface-overlay">
                    <ShowImage
                      sizes="(min-width: 640px) 144px, 96px"
                      sources={[
                        topShow.images.poster ? getOptimizedImageUrl(topShow.images.poster, 'poster') : null,
                        topShow.images.thumbnail ? getOptimizedImageUrl(topShow.images.thumbnail, 'thumbnail') : null,
                      ]}
                      alt={`${topShow.title} poster`}
                      className="w-full h-full object-cover"
                      fallback={<div className="w-full h-full bg-surface-overlay" />}
                    />
                  </Link>
                )}
                <div className="min-w-0 flex-1">
                  <p className="inline-block rounded bg-brand px-2 py-0.5 text-sm font-extrabold text-gray-900">No. 1</p>
                  <p className="mt-2 text-[11px] font-bold uppercase tracking-wider text-brand" id="no1">The most-named show</p>
                  <h2 className="mt-1 text-2xl sm:text-3xl font-extrabold text-white leading-tight">
                    {topShow ? <Link href={`/show/${topShow.slug}`} className="hover:text-brand transition-colors">{top.title}</Link> : top.title}
                  </h2>
                  <p className="mt-2 text-sm text-gray-200">
                    <span className="font-bold text-brand">{top.count} of {tally.listCount}</span> critics named it
                  </p>
                  <ul className="mt-3 divide-y divide-white/10 border-y border-white/10">
                    {listsNaming(top, collection.lists).map(l => (
                      <li key={l.id} className="flex items-center gap-3 py-1.5 text-sm text-gray-200">
                        <OutletChip label={l.outletShort} />
                        <span>{l.critic}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              </div>
            </section>
          )}

          {groups.map(g => (
            <section key={g.count} className="mt-8">
              <h2 className="text-lg font-bold text-white">
                {!top && g.count === tally.rows[0]?.count && g.rows.length > 1 ? 'Tied for most named: ' : ''}Named on {g.count} {g.count === 1 ? 'list' : 'lists'}
                <span className="ml-2 text-sm font-normal text-fg-muted">{g.rows.length} {g.rows.length === 1 ? 'show' : 'shows'}</span>
              </h2>
              <div className="mt-3 space-y-2" role="list">
                {g.rows.map((row, i) => {
                  const show = showFor(row);
                  if (show) {
                    return (
                      <ShowListCard
                        key={row.key}
                        show={serialize(show)}
                        index={i}
                        scoreMode="critics"
                        hideStatus
                        metaSlot={namedBy(row)}
                      />
                    );
                  }
                  return (
                    <div key={row.key} role="listitem" className="card flex items-center gap-3 px-3 sm:px-5 py-3">
                      <div className="min-w-0 flex-1">
                        <p className="font-bold text-white">{row.title}</p>
                        {namedBy(row)}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
          ))}

          <section className="mt-10" aria-labelledby="the-lists">
            <h2 id="the-lists" className="text-lg font-bold text-white">The lists</h2>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              {collection.lists.map(l => (
                <article key={l.id} className="card p-4">
                  <div className="flex items-center gap-2">
                    <OutletChip label={l.outletShort} />
                    <p className="text-sm font-bold text-white">{l.critic}</p>
                  </div>
                  <p className="mt-1 text-xs text-fg-muted">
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

          <p className="mt-8 text-xs text-fg-muted">
            How this works: each list counts once per show. Shows tie when the same number of lists named them; within a tie, shows named by more publications come first.
            Scores are our Critic Scores, from every review we track, not from these lists.
          </p>
        </div>
      </main>
    </>
  );
}
