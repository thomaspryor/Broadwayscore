'use client';

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import ScrollRow from '@/components/ScrollRow';
import { MiniShowCard } from '@/components/show-cards';
import { useAuth } from '@/contexts/AuthContext';
import { useTaste } from '@/hooks/useTaste';
import { getMarketDate } from '@/lib/date-utils';
import { MIN_HOME_PICKS, lovedCount, pickFor, type PicksCityFile } from '@/lib/picks';
import { pickAsCard } from '@/lib/picks-card';
import { PICKS_SLOT_ID, holdPicksRow, rememberPicksRow } from '@/lib/picks-device';
import { trackUgc } from '@/lib/ugc-analytics';

const ROW = 8;

/**
 * "Picked for you" on the home page (BRO-10298): New York shows matched to the
 * ones this visitor loved. Renders nothing, and downloads nothing, until they
 * have loved at least one show. New York only, as the rest of this page is;
 * the full page has London.
 */
export default function PickedForYouRow() {
  const taste = useTaste();
  const slot = useRef<HTMLDivElement>(null);
  const [file, setFile] = useState<PicksCityFile | null | 'failed'>(null);
  const known = taste !== null && taste !== 'failed' ? taste : null;
  const wanted = !!known && lovedCount(known) > 0;

  useEffect(() => {
    if (!wanted) return;
    let live = true;
    fetch('/data/picks/new-york.json')
      .then((r) => { if (!r.ok) throw new Error(String(r.status)); return r.json() as Promise<PicksCityFile>; })
      .then((f) => { if (live) setFile(f); }, () => { if (live) setFile('failed'); });
    return () => { live = false; };
  }, [wanted]);

  // The page's own script holds the space on a full load; moving here from another page does not run it.
  useLayoutEffect(holdPicksRow, []);

  // Saved before this visit: left out. One bookmarked in this row keeps its card.
  const savedBefore = useRef<ReadonlySet<string> | null>(null);
  // Signing in from the header changes whose list this is, without a reload.
  const { user } = useAuth();
  const person = useRef(user?.id);
  if (person.current !== user?.id) { person.current = user?.id; savedBefore.current = null; }
  if (known && !savedBefore.current) savedBefore.current = known.saved;

  const picks = useMemo(
    () => {
      if (!known || !wanted || !file || file === 'failed') return [];
      const all = pickFor(file, { ...known, saved: savedBefore.current ?? known.saved }, getMarketDate('broadway'));
      const linked = all.findIndex((p) => p.because);
      // The row promises a link to something they loved: one further down the list takes the last place.
      return linked < 0 ? [] : linked < ROW ? all.slice(0, ROW) : [...all.slice(0, ROW - 1), all[linked]];
    },
    [known, wanted, file],
  );
  const shown = picks.length >= MIN_HOME_PICKS;
  const matched = picks.filter((p) => p.because).length;
  const settled = taste === 'failed' || (!!known && !wanted) || file !== null;

  // The page held this row's space before it loaded; once it is decided, the row is its own size (or none).
  useEffect(() => {
    if (!settled) return;
    slot.current?.style.removeProperty('min-height');
    if (taste !== 'failed' && file !== 'failed') rememberPicksRow(shown);
    if (shown) trackUgc('picks_row_shown', { matched });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per decision, not per bookmark tap
  }, [settled, shown]);

  return (
    <div ref={slot} id={PICKS_SLOT_ID} suppressHydrationWarning>
      {shown && (
        <section className="mb-4 sm:mb-6" data-testid="picked-for-you">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-base font-bold text-white">Picked for you</h2>
            <Link href="/my-shows/picks" prefetch={false} aria-label="See all picks for you" className="flex items-center gap-1 text-xs text-gray-400 hover:text-brand transition-colors">
              See all
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
            </Link>
          </div>
          <ScrollRow>
            {picks.map(({ show, because }) => (
              <div key={show.id} className="flex-shrink-0 w-28 sm:w-32">
                <MiniShowCard show={pickAsCard(show)} eager />
                <p className="text-xs text-fg-muted leading-snug mt-1 line-clamp-3 break-words">{because ? <>Because you loved <span className="font-semibold text-gray-200">{because.title}</span></> : 'Top reviewed'}</p>
              </div>
            ))}
          </ScrollRow>
        </section>
      )}
    </div>
  );
}
