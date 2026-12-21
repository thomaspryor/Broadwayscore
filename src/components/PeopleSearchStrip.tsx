'use client';
import { useEffect, useMemo } from 'react';
import Link from 'next/link';
import { usePeopleIndex } from '@/hooks/usePeopleIndex';
import { matchPeople, hasStrongPeopleMatch, MIN_PEOPLE_QUERY } from '../../scripts/lib/people-search-match';

/**
 * Critic and publication matches for a browse-page search box (BRO-9577).
 * The box filters the show list below it; matching critics and publications
 * lead that list as result rows linking to their pages, from the same index and matcher the
 * header search uses. Renders nothing when the query matches no one.
 */
export default function PeopleSearchStrip({ query }: { query: string }) {
  const { people, load } = usePeopleIndex();
  const q = query.trim();
  const active = q.length >= MIN_PEOPLE_QUERY;
  // Re-run per query so a failed fetch is retried as the visitor keeps typing.
  useEffect(() => { if (active) void load(); }, [active, q, load]);
  const matched = useMemo(
    // Only when the box names a critic or publication; a mid-word hit would be clutter on a browse page.
    () => (people && active && hasStrongPeopleMatch(people, q) ? matchPeople(people, q) : { critics: [], outlets: [] }),
    [people, active, q],
  );
  if (matched.critics.length + matched.outlets.length === 0) return null;
  const reviews = (n: number) => `${n.toLocaleString()} review${n === 1 ? '' : 's'}`;
  // Result rows, the same shape as the header search's: name, what it is, and a chevron.
  const row = (key: string, href: string, name: string, sub: string) => (
    <Link key={key} href={href} className="flex items-center gap-3 px-4 py-3 hover:bg-white/5 transition-colors" data-testid="people-search-row">
      <span className="font-semibold text-white truncate">{name}</span>
      <span className="text-sm text-gray-400 truncate min-w-0">{sub}</span>
      <svg className="ml-auto w-4 h-4 flex-shrink-0 text-fg-muted" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
      </svg>
    </Link>
  );
  return (
    <div className="card mb-3 divide-y divide-white/5 overflow-hidden" role="region" aria-label="Critics and publications matching your search">
      {matched.outlets.map(o => row(`o:${o[1]}`, `/critics/outlets/${o[1]}`, o[0], `Publication · ${reviews(o[2])}`))}
      {matched.critics.map(c => row(`c:${c[1]}`, `/critics/${c[1]}`, c[0], c[2] ? `Critic · ${c[2]}` : 'Critic'))}
    </div>
  );
}
