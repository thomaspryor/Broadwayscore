'use client';

import { featureFlags } from '@/config/feature-flags';
import { useAuth } from '@/contexts/AuthContext';
import { useSeenShowIds } from './useSeenShowIds';

/**
 * "How many have you seen?" on a critics' list tally (owner 2026-12-22,
 * inspired by Broadway Radar). Counts the shows on the lists the visitor has
 * marked seen; signed out with nothing saved on this device, it offers sign-in.
 */
export default function SeenCount({ showIds, unmatched, topIds }: { showIds: string[]; unmatched: number; topIds: string[] }) {
  const { showSignIn } = useAuth();
  const { ready, failed, signedIn, seen } = useSeenShowIds();
  if (!featureFlags.userAccounts) return null;
  // Only shows with a page can be marked seen, so they are the total (100% is reachable).
  const total = showIds.length;

  const seenCount = showIds.filter(id => seen.has(id)).length;
  const seenTop = topIds.filter(id => seen.has(id)).length;
  const pct = total ? Math.round((seenCount / total) * 100) : 0;
  const askSignIn = ready && !signedIn && seenCount === 0;

  return (
    <section aria-labelledby="seen-title" className="card mt-6 p-4 sm:p-5" data-testid="seen-count">
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <div className="min-w-[7rem]">
          <h2 id="seen-title" className="text-xs font-bold uppercase tracking-wider text-fg-muted">You&rsquo;ve seen</h2>
          <p className="mt-1 text-4xl sm:text-5xl font-extrabold tabular-nums leading-none text-brand" aria-live="polite">
            {ready && !askSignIn && !failed ? seenCount : '?'}<span className="text-fg-muted">/{total}</span>
          </p>
        </div>
        <div className="flex-1 min-w-[14rem]">
          {!ready ? (
            <p className="text-sm text-fg-muted">Counting your shows&hellip;</p>
          ) : failed ? (
            <p className="text-sm text-gray-300">We couldn&rsquo;t load your shows just now. Reload the page to try again.</p>
          ) : askSignIn ? (
            <>
              <p className="text-base font-bold text-white">How many of these {total} shows have you seen?</p>
              <p className="mt-1 text-sm text-gray-300">Sign in and we&rsquo;ll count them from the shows you&rsquo;ve marked seen.</p>
              {unmatched > 0 && <p className="mt-1 text-xs text-fg-muted">{unmatched} {unmatched === 1 ? 'pick has' : 'picks have'} no show page yet, so {unmatched === 1 ? 'it isn’t' : 'they aren’t'} counted.</p>}
              <button
                type="button"
                onClick={() => showSignIn('generic', 'collection_seen_count')}
                className="mt-3 min-h-[44px] rounded-lg bg-cta px-4 py-2 text-sm font-bold text-white text-shadow-cta hover:opacity-90 transition-opacity"
              >
                Sign in to count
              </button>
            </>
          ) : (
            <>
              <div className="h-2 rounded-full bg-surface-overlay overflow-hidden" aria-hidden="true">
                <div className="h-full rounded-full bg-brand" style={{ width: `${pct}%` }} />
              </div>
              <p className="mt-2 text-sm text-gray-300">
                {seenCount === 0
                  ? 'None yet. Mark a show seen on its page and it counts here.'
                  : <>That&rsquo;s {pct}% of the shows the critics named{topIds.length ? <>, including <span className="font-bold text-white">{seenTop} of the top {topIds.length}</span></> : null}.</>}
              </p>
              {!signedIn && (
                <p className="mt-1 text-xs text-fg-muted">
                  Counted from this device.{' '}
                  <button type="button" onClick={() => showSignIn('generic', 'collection_seen_count')} className="inline-flex min-h-[44px] items-center text-brand underline underline-offset-2">Sign in</button> to keep it.
                </p>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
