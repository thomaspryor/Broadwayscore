'use client';
/**
 * "Share my 2026" on the Stats tab (BRO-10204): a preview of the year's
 * picture and one button that opens the share sheet, or downloads it where
 * the browser cannot share files.
 *
 * The picture is drawn as soon as the sheet opens, never on the tap: iOS
 * Safari only opens its share sheet while the tap is fresh.
 */

import { useEffect, useMemo, useState } from 'react';
import { Modal, ModalCloseButton } from '@/components/show-cards';
import { computeYearRecap, recapTitle, recapYearFor, type StatsReviews, type YearRecap } from '@/lib/stats';
import { HOUSE_INDEX, type StatsBundle, type StatsShow } from '@/lib/stats-ui/bundle';
import { renderRecapPicture } from '@/lib/stats-ui/recap-canvas';
import { isOwnShowId } from '@/lib/own-shows';
import { canShareImages, shareOrSaveImage } from '@/lib/share-image';
import { captureEvent } from '@/lib/posthog-events';
import { pressableClass } from './primitives';


interface Props {
  bundle: StatsBundle;
  shows: Record<string, StatsShow>;
  statsReviews: StatsReviews | null;
  /** The critic line needs this file; the picture waits for it to settle. */
  reviewsLoading: boolean;
  today: string;
}

export default function YearRecapShare({ bundle, shows, statsReviews, reviewsLoading, today }: Props) {
  const [open, setOpen] = useState(false);
  const { allRows, showMeta, scope } = bundle;
  // The picture is made to be posted, and hand-added shows are promised private (BRO-10232).
  const rows = useMemo(() => allRows.filter(r => !isOwnShowId(r.show_id)), [allRows]);
  const year = recapYearFor(scope, today);
  const recap = useMemo(
    () =>
      year === null
        ? null
        : computeYearRecap({ rows, showMeta, reviews: statsReviews, year, today, houseIndex: HOUSE_INDEX }),
    [rows, showMeta, statsReviews, year, today],
  );
  if (!recap) return null;

  return (
    <>
      <button
        type="button"
        data-testid="stats-recap-open"
        onClick={() => {
          setOpen(true);
          captureEvent('year_recap_opened', { year: recap.year, shows: recap.shows });
        }}
        aria-haspopup="dialog"
        className={`${pressableClass} relative after:absolute after:inset-x-0 after:-inset-y-1 inline-flex items-center gap-2 rounded-full bg-white/5 border border-white/10 text-gray-200 hover:text-white hover:border-white/20 px-4 min-h-[40px] text-sm font-semibold`}
      >
        <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M12 15V3m0 0L8 7m4-4l4 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7" />
        </svg>
        Share my {recap.year}
      </button>
      <Modal isOpen={open} onClose={() => setOpen(false)} maxWidth="sm" bottomSheet ariaLabel={recapTitle(recap)}>
        <RecapSheet recap={recap} shows={shows} waiting={reviewsLoading} onClose={() => setOpen(false)} />
      </Modal>
    </>
  );
}

type Picture = { status: 'drawing' } | { status: 'ready'; blob: Blob; url: string } | { status: 'error' };

function RecapSheet({ recap, shows, waiting, onClose }: { recap: YearRecap; shows: Record<string, StatsShow>; waiting: boolean; onClose: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [picture, setPicture] = useState<Picture>({ status: 'drawing' });
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [canShare] = useState(canShareImages);

  // Only shows we can name; an id with no catalog row has nothing to print.
  const tied = recap.topShowIds.filter((id) => shows[id]);
  const favoriteId = picked && tied.includes(picked) ? picked : (tied[0] ?? null);

  useEffect(() => {
    let cancelled = false;
    let url: string | null = null;
    // Before the wait check: a picture made from older numbers must not stay shareable.
    setPicture({ status: 'drawing' });
    if (waiting) return;
    renderRecapPicture({ recap, shows, favoriteId })
      .then((blob) => {
        if (cancelled) return;
        url = URL.createObjectURL(blob);
        setPicture({ status: 'ready', blob, url });
      })
      .catch((e) => {
        if (cancelled) return;
        console.error('[recap] picture failed', e);
        captureEvent('year_recap_failed', { reason: (e as Error)?.message ?? 'unknown' });
        setPicture({ status: 'error' });
      });
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [recap, shows, favoriteId, waiting, attempt]);

  const share = async () => {
    if (picture.status !== 'ready' || sharing) return;
    setNotice(null);
    setSharing(true);
    try {
      // The picture alone (it names the site): a link beside it can hide image-only apps like Instagram.
      const outcome = await shareOrSaveImage(picture.blob, `my-${recap.year}-in-theater.png`);
      if (outcome === 'cancelled') return;
      captureEvent('year_recap_shared', { year: recap.year, method: outcome === 'shared' ? 'share_sheet' : 'download' });
      if (outcome === 'saved') setNotice('Saved to your downloads.');
    } catch {
      setNotice('Couldn’t open sharing. Press and hold the picture to save it.');
    } finally {
      setSharing(false);
    }
  };

  return (
    <div className="p-card-lg" data-testid="stats-recap-sheet">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="text-lg font-bold text-white">{recapTitle(recap)}</h2>
        <ModalCloseButton onClick={onClose} className="-mr-6" />
      </div>

      <div className="mx-auto h-[44dvh] sm:h-[52dvh] max-h-[480px] aspect-[9/16] rounded-xl overflow-hidden bg-surface-overlay border border-white/10 flex items-center justify-center" aria-busy={picture.status === 'drawing'}>
        {picture.status === 'ready' && (
          // A blob: picture drawn in this browser, so next/image has nothing to optimize.
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={picture.url}
            alt={`Picture: ${recapTitle(recap)}`}
            className="ph-no-capture w-full h-full"
            data-testid="stats-recap-image"
          />
        )}
        {picture.status === 'drawing' && <div className="w-6 h-6 rounded-full border-2 border-brand border-t-transparent animate-spin" />}
        {picture.status === 'error' && (
          <div className="px-6 text-center">
            <p className="text-sm text-gray-300 mb-4">Couldn’t make the picture.</p>
            <button type="button" onClick={() => setAttempt((n) => n + 1)} className="btn-secondary text-sm min-h-[44px]">
              Try again
            </button>
          </div>
        )}
      </div>

      {tied.length > 1 && (
        <div className="mt-4">
          <p className="text-xs text-gray-300 mb-2">
            Your top rating was a tie. Pick your top show:
          </p>
          <div className="flex gap-2 overflow-x-auto pb-1 -mx-6 px-6">
            {tied.map((id) => (
              <button
                key={id}
                type="button"
                data-testid={`stats-recap-pick-${id}`}
                aria-pressed={id === favoriteId}
                onClick={() => setPicked(id)}
                className={`${pressableClass} flex-shrink-0 max-w-[280px] truncate rounded-full border px-3.5 min-h-[44px] text-sm ${
                  id === favoriteId ? 'bg-white/15 border-white/40 text-white font-semibold' : 'bg-white/5 border-white/10 text-gray-300 hover:text-white'
                }`}
              >
                {shows[id].title}
              </button>
            ))}
          </div>
        </div>
      )}

      <button type="button" onClick={share} disabled={picture.status !== 'ready' || sharing} className="btn btn-primary w-full mt-5 disabled:opacity-50" data-testid="stats-recap-share">
        {canShare ? 'Share picture' : 'Save picture'}
      </button>
      <p className="text-xs text-fg-muted mt-3 text-center" role="status">
        {notice ?? 'Made on your device. Only you see it until you share it.'}
      </p>
    </div>
  );
}
