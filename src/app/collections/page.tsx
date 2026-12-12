import Link from 'next/link';
import type { Metadata } from 'next';
import { getAllCollections, getCollectionTally } from '@/lib/data-collections';
import Breadcrumb from '@/components/Breadcrumb';
import { BASE_URL, SITE_OG_IMAGE } from '@/lib/seo';

export const metadata: Metadata = {
  title: 'Collections: Critics’ Lists, Tallied',
  description: 'Year-end best-of lists and other critics’ lists, gathered and tallied in one place.',
  alternates: { canonical: `${BASE_URL}/collections` },
  openGraph: { images: [SITE_OG_IMAGE], title: 'Collections', url: `${BASE_URL}/collections` },
};

export default function CollectionsIndexPage() {
  const collections = getAllCollections().sort((a, b) => (b.published ?? '').localeCompare(a.published ?? ''));
  return (
    <main className="min-h-screen bg-surface">
      <div className="max-w-3xl mx-auto px-4 py-8 sm:py-10">
        <Breadcrumb className="mb-4" items={[{ label: 'Home', href: '/' }, { label: 'Collections' }]} />
        <h1 className="text-3xl font-bold text-white">Collections</h1>
        <p className="mt-2 text-sm text-gray-300">Critics&apos; lists from across the press, gathered and tallied.</p>
        <div className="mt-6 space-y-3">
          {collections.map(c => {
            const t = getCollectionTally(c);
            return (
              <Link key={c.slug} href={`/collections/${c.slug}`} className="card-interactive block p-4">
                <p className="text-lg font-bold text-white">{c.title}</p>
                {c.kicker && <p className="text-xs font-bold uppercase tracking-wider text-brand">{c.kicker}</p>}
                <p className="mt-1 text-sm text-gray-300">
                  {t.listCount} lists · {t.outletCount} publications{t.rows[0] && t.tiedAtTop === 1 ? ` · No. 1: ${t.rows[0].title}` : t.tiedAtTop > 1 ? ` · ${t.tiedAtTop} ${t.tiedAtTop === 1 ? 'show' : 'shows'} tied for No. 1` : ''}
                </p>
              </Link>
            );
          })}
        </div>
      </div>
    </main>
  );
}
