'use client';
import { useEffect, useMemo } from 'react';
import Link from 'next/link';
import { usePeopleIndex } from '@/hooks/usePeopleIndex';
import { matchPeople, hasStrongPeopleMatch, MIN_PEOPLE_QUERY } from '../../scripts/lib/people-search-match';

/**
 * Critic and publication matches for a browse-page search box (BRO-9577).
 * The box filters the show grid below it; this adds one line of links to the
 * matching critic and publication pages, from the same index and matcher the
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
  const link = 'inline-block py-1 text-brand hover:text-brand-hover';
  return (
    <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm" role="region" aria-label="Critics and publications matching your search">
      <span className="text-xs font-semibold uppercase tracking-wider text-fg-muted">Critics and publications</span>
      {matched.critics.map(c => (
        <Link key={`c:${c[1]}`} href={`/critics/${c[1]}`} className={link}>{c[0]}</Link>
      ))}
      {matched.outlets.map(o => (
        <Link key={`o:${o[1]}`} href={`/critics/outlets/${o[1]}`} className={link}>{o[0]}</Link>
      ))}
    </div>
  );
}
