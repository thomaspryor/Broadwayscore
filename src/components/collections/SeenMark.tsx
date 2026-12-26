'use client';

import { useSeenShowIds } from './useSeenShowIds';

/** A small gold check beside a show the visitor has marked seen (critics' list tally). */
export default function SeenMark({ showId }: { showId: string }) {
  const { ready, seen } = useSeenShowIds();
  if (!ready || !seen.has(showId)) return null;
  return (
    <span className="ml-1 shrink-0 text-xs font-bold text-score-must-see" title="You've seen this">
      <span aria-hidden="true">✓</span>
      <span className="sr-only"> (you&rsquo;ve seen it)</span>
    </span>
  );
}
