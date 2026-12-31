'use client';

import { featureFlags } from '@/config/feature-flags';
import { useAuth } from '@/contexts/AuthContext';
import { useSeenShowIds } from './useSeenShowIds';

/**
 * "How many have you seen?" on a critics' list tally (owner 2026-12-22,
 * inspired by Broadway Radar). Counts the shows on the lists the visitor has
 * marked seen; signed out with nothing saved on this device, it offers sign-in.
 */
export default function SeenCount({ showIds, unmatched, topIds, className = '' }: { showIds: string[]; unmatched: number; topIds: string[]; className?: string }) {
  const { showSignIn } = useAuth();
  const { ready, failed, signedIn, seen } = useSeenShowIds();
  if (!featureFlags.userAccounts) return null;

  const seenCount = showIds.filter(id => seen.has(id)).length;
  const seenTop = topIds.filter(id => seen.has(id)).length;
  const askSignIn = ready && !signedIn && seenCount === 0;

  // The hero number is the top 10 in table order (ties at 10th broken by more lists, as the table
  // shows them), so it is always out of 10 (owner, Dec 22: "X/10 as the big hero number").
  const topN = topIds.length;
  const number = ready && !askSignIn && !failed ? seenTop : '?';
  const signIn = () => showSignIn('generic', 'collection_seen_count');
  return (
    <section aria-labelledby="seen-title" className={`card mt-3 flex items-center gap-3 sm:gap-5 px-3 py-2 sm:px-4 sm:py-3 lg:justify-between ${className}`} data-testid="seen-count">
      <div className="shrink-0">
        <h2 id="seen-title" className="text-xs font-bold uppercase tracking-wider text-fg-muted">Top {topN} seen</h2>
        <p className="text-4xl sm:text-5xl font-extrabold tabular-nums leading-none text-brand" aria-live="polite">
          {number}<span className="text-fg-muted">/{topN}</span>
        </p>
      </div>
      <p className={`min-w-0 flex-1 text-xs sm:text-sm text-gray-300 ${ready && !failed && !signedIn ? 'lg:hidden' : ''}`}>
        {!ready ? 'Counting your shows\u2026'
          : failed ? 'Couldn\u2019t load your shows. Reload to try again.'
          : askSignIn ? <>How many have you seen?<span className="hidden sm:inline">{unmatched > 0 ? ` ${unmatched} ${unmatched === 1 ? 'pick has' : 'picks have'} no show page yet.` : ''}</span></>
          : <>{seenCount === 0 ? 'Mark a show seen and it counts here.' : <>{seenCount} {seenCount === 1 ? 'show' : 'shows'} seen across all the lists.</>}</>}
      </p>
      {ready && !failed && !signedIn && (
        <button
          type="button"
          onClick={signIn}
          className="shrink-0 min-h-[44px] rounded-lg bg-cta px-3 py-1.5 text-sm font-bold text-white text-shadow-cta hover:opacity-90 transition-opacity"
        >
          {askSignIn ? 'Sign in to count' : 'Sign in to save'}
        </button>
      )}
    </section>
  );
}
