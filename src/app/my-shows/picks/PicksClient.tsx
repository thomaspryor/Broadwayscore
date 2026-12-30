'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import Breadcrumb from '@/components/Breadcrumb';
import { Poster, SectionBand } from '@/components/user/upcoming-cards';
import { ScoreBadge, ShowMoreButton, ToggleBar } from '@/components/show-cards';
import { useToastSafe } from '@/components/ui/Toast';
import { useAuth } from '@/contexts/AuthContext';
import { useLocalWatchlist } from '@/hooks/useLocalWatchlist';
import { useTaste } from '@/hooks/useTaste';
import { useWatchlist } from '@/hooks/useWatchlist';
import { getClosingLabel } from '@/lib/closing-label';
import { getMarketDate } from '@/lib/date-utils';
import { LOVED_FROM, PICK_CITIES, defaultPickCity, inSentence, lovedCount, pickFor, ratedStars, type PastShow, type Pick, type PickCity, type PickShow, type PicksCityFile, type Taste } from '@/lib/picks';
import { setPick } from '@/lib/picks-device';
import { safeReplaceState } from '@/lib/safe-replace-state';
import { trackUgc } from '@/lib/ugc-analytics';

// Picked for you (BRO-10298): well-reviewed shows the reader hasn't seen, the
// ones that share something with a show they loved first. All of it is worked
// out in the browser; see src/lib/picks.ts.

const ROWS = 8;
/** Below this many loved shows, the page offers to add more. */
const ENOUGH_LOVED = 5;
const TOAST_GROUP = 'picks';
const MARKET: Record<string, string> = { broadway: 'Broadway', 'off-broadway': 'Off-Broadway', 'west-end': 'West End', 'off-west-end': 'Off-West End' };
const CHIP = 'tap-compact inline-flex items-center gap-1 sm:gap-1.5 h-8 px-2 sm:px-2.5 rounded-badge text-sm font-semibold ring-1 ring-inset whitespace-nowrap transition-colors';
const CHIP_OFF = 'bg-white/[0.06] ring-white/10 text-gray-200 hover:ring-white/25';
/** ?mock=1 on localhost: ratings to lay out without an account (visual QA only). ?mock=0 is a first visit. */
const MOCK_RATED = 16;

const isCity = (v: string | null): v is PickCity => PICK_CITIES.some((c) => c.value === v);
const cityToday = (city: PickCity) => getMarketDate(city === 'london' ? 'west-end' : 'broadway');
const shortDay = (day: string, today: string) => new Date(`${day.slice(0, 10)}T12:00:00Z`).toLocaleDateString('en-US', {
  month: 'short', day: 'numeric', timeZone: 'UTC', ...(Date.parse(day) - Date.parse(today) > 300 * 86400000 ? { year: 'numeric' as const } : {}),
}).replace(' ', '\u00a0');

type Files = Partial<Record<PickCity, PicksCityFile>>;

export default function PicksClient() {
  const [files, setFiles] = useState<Files>({});
  const [failed, setFailed] = useState(false);
  const [city, setCity] = useState<PickCity | null>(null);
  const [mock, setMock] = useState<string | null>(null);
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const real = useTaste();

  const loadFiles = useCallback(async () => {
    setFailed(false);
    const got = await Promise.all(PICK_CITIES.map(async ({ value }) => {
      try {
        const res = await fetch(`/data/picks/${value}.json`);
        return res.ok ? ([value, (await res.json()) as PicksCityFile] as const) : null;
      } catch { return null; }
    }));
    const ok = got.filter((x): x is NonNullable<typeof x> => x !== null);
    setFiles(Object.fromEntries(ok));
    if (ok.length < PICK_CITIES.length) setFailed(true);
  }, []);

  // After mount, so the server and the browser render the same shell.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const wanted = q.get('city');
    if (isCity(wanted)) setCity(wanted);
    if (window.location.hostname === 'localhost') setMock(q.get('mock'));
    void loadFiles();
  }, [loadFiles]);

  const taste = useMemo((): Taste | null | 'failed' => {
    if (mock !== '1' || real === null || real === 'failed') return real;
    const starters = files['new-york']?.past.slice(0, MOCK_RATED) ?? [];
    const ratings = new Map(real.ratings);
    starters.forEach((p, i) => ratings.set(p.ids[0], i % 5 === 4 ? 2.5 : 5 - (i % 3) / 2));
    return { ...real, ratings };
  }, [mock, real, files]);

  const ready = taste !== null && taste !== 'failed' ? taste : null;
  // Shows saved before this visit are not news. One saved from this page stays, with its button filled in.
  const savedBefore = useRef<ReadonlySet<string> | null>(null);
  // Signing in from the header changes whose lists these are, without a reload.
  const { user } = useAuth();
  const person = useRef(user?.id);
  if (person.current !== user?.id) { person.current = user?.id; savedBefore.current = null; }
  if (ready && !savedBefore.current) savedBefore.current = ready.saved;

  const loadedCount = Object.keys(files).length;
  const loved = ready ? lovedCount(ready) : 0;
  useEffect(() => {
    if (ready && choosing === null && loadedCount > 0) setChoosing(loved === 0);
  }, [ready, choosing, loved, loadedCount]);

  useEffect(() => {
    if (city || !ready || loadedCount === 0) return;
    if (loadedCount === PICK_CITIES.length) setCity(defaultPickCity(files, [...ready.ratings.keys(), ...ready.loved]));
    else if (failed) setCity(Object.keys(files)[0] as PickCity); // one city would not load: open the other
  }, [city, ready, files, loadedCount, failed]);

  useEffect(() => {
    if (!city) return;
    const url = new URL(window.location.href);
    url.searchParams.set('city', city);
    safeReplaceState(url.pathname + url.search, window.history.state);
  }, [city]);

  const today = cityToday(city ?? 'new-york');
  const file = city ? files[city] : undefined;
  const picks = useMemo(
    () => (file && ready ? pickFor(file, { ...ready, saved: savedBefore.current ?? ready.saved }, today) : null),
    [file, ready, today],
  );

  const tracked = useRef('');
  useEffect(() => {
    if (!picks || !city || choosing === null || mock) return;
    const key = `${city}|${choosing}`;
    if (tracked.current === key) return;
    tracked.current = key;
    trackUgc('picks_viewed', { city, choosing, matched: picks.matched.length, loved });
  }, [picks, city, choosing, loved, mock]);

  const show = (on: boolean) => {
    setChoosing(on);
    window.scrollTo({ top: 0 });
  };
  // Near the top while there is little to go on, at the end after that.
  const addLoved = (
    <button type="button" onClick={() => show(true)} className="toolbar-control w-full !justify-between !h-auto !py-3 mb-6 text-left">
      <span>
        <span className="block">Tap a few more shows you loved</span>
        <span className="block text-sm font-normal text-fg-muted">Each one can add more matched picks</span>
      </span>
      <span aria-hidden="true" className="text-gray-400">›</span>
    </button>
  );
  const skipped = file && ready ? file.shows.filter((s) => ready.dismissed.includes(s.id)) : [];
  const loadFailed = taste === 'failed' || (failed && (loadedCount === 0 || (!!city && !file)));

  return (
    <div className={`ph-mask max-w-3xl mx-auto px-4 sm:px-6 pt-4 sm:pt-8 ${choosing ? 'pb-28' : 'pb-12'}`} data-testid="picks-page" data-ready={picks && choosing !== null ? 'true' : undefined}>
      <Breadcrumb className="mb-3" items={[{ label: 'To See', href: '/my-shows?tab=watchlist' }, { label: 'Picked for you' }]} />
      <h1 className="text-3xl sm:text-4xl leading-tight font-bold text-white mb-1">Picked for you</h1>
      <p className="text-sm text-gray-400 mb-4">
        {choosing ? 'Tell us a few shows you loved and we’ll find what to see next.' : loved > 0 ? 'Well-reviewed shows you haven’t seen, matched to the ones you loved.' : 'Well-reviewed shows you haven’t seen.'}
      </p>
      <div className="mb-4">
        <ToggleBar variant="pill" size="compact" ariaLabel="City" options={PICK_CITIES as { value: PickCity; label: string }[]} value={city ?? 'new-york'} onChange={setCity} />
      </div>

      {loadFailed ? (
        <div className="card p-5 text-center">
          <p className="text-sm text-gray-300 mb-3">Couldn’t load your picks. Check your connection and try again.</p>
          <button type="button" className="toolbar-control" onClick={() => { if (taste === 'failed') window.location.reload(); else void loadFiles(); }}>Try again</button>
        </div>
      ) : !picks || !ready || !file || choosing === null ? (
        <div aria-hidden="true" className="animate-pulse space-y-3">
          {[1, 2, 3, 4].map((i) => <div key={i} className="h-28 rounded-xl bg-surface-raised" />)}
        </div>
      ) : choosing ? (
        <Starter past={file.past} taste={ready} loved={loved} onDone={() => show(false)} />
      ) : (
        <>
          {picks.matched.length > 0 && <Rows key={`matched-${city}`} title="Matched to shows you loved" picks={picks.matched} saved={ready.saved} today={today} />}
          {loved < ENOUGH_LOVED && addLoved}
          {picks.more.length > 0 && <Rows key={`more-${city}`} title={picks.matched.length ? 'More top-reviewed shows you haven’t seen' : 'Top-reviewed shows you haven’t seen'} picks={picks.more} saved={ready.saved} today={today} />}
          {picks.matched.length + picks.more.length === 0 && (
            <div className="card p-5 text-center">
              <p className="text-base font-semibold text-white mb-1">You’re all caught up here</p>
              <p className="text-sm text-gray-400">You’ve seen, saved or skipped every well-reviewed show in this city. New ones appear as they open.</p>
            </div>
          )}
          {loved >= ENOUGH_LOVED && addLoved}
          {skipped.length > 0 && (
            <button type="button" onClick={() => skipped.forEach((s) => setPick('dismissed', s.id, false))} className="block mx-auto h-11 px-4 text-sm text-gray-400 underline decoration-white/30 underline-offset-4 hover:text-white transition-colors">
              Bring back what you skipped ({skipped.length})
            </button>
          )}
        </>
      )}
    </div>
  );
}

function Rows({ title, picks, saved, today }: { title: string; picks: Pick[]; saved: ReadonlySet<string>; today: string }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="mb-6" data-testid="picks-section">
      <SectionBand title={title} as="h2" />
      <ul className="space-y-5">
        {(open ? picks : picks.slice(0, ROWS)).map((p) => <PickRow key={p.show.id} pick={p} saved={saved.has(p.show.id)} today={today} />)}
      </ul>
      {picks.length > ROWS && <ShowMoreButton className="mt-3" expanded={open} onToggle={() => setOpen((o) => !o)} moreLabel={`Show ${picks.length - ROWS} more`} />}
    </section>
  );
}

/** A few shows only have a square picture; filling a tall frame cuts its title in half, so show all of it. */
function wholeIfSquare(e: React.SyntheticEvent) {
  const img = e.target as HTMLImageElement;
  if (img.naturalWidth > img.naturalHeight * 0.85) img.style.objectFit = 'contain';
}

function PickRow({ pick: { show, because }, saved, today }: { pick: Pick; saved: boolean; today: string }) {
  const href = `/show/${show.slug}`;
  return (
    <li className="flex items-start gap-2.5 sm:gap-3" data-testid="pick-row">
      <Link href={href} tabIndex={-1} aria-hidden="true" onLoadCapture={wholeIfSquare} className="relative flex-shrink-0 w-16 h-24 sm:w-[72px] sm:h-[108px] rounded-lg overflow-hidden bg-surface-overlay">
        <Poster url={show.poster} sizes="72px" />
      </Link>
      <div className="flex-1 min-w-0">
        <Link // design-lint-ok[clamped-link]: globals.css gives links in a list item no 44px minimum height, so the title sits right on its line
          href={href} className="font-bold text-white text-base leading-tight line-clamp-2 break-words hover:text-brand transition-colors">{show.title}</Link>
        <p className={`text-xs text-fg-muted mt-0.5 ${show.closingDate ? '' : 'truncate'}`}>
          {MARKET[show.category] ?? 'Broadway'} · {show.closingDate ? <span className="text-gray-300">{getClosingLabel(show, '').prefix} {shortDay(show.closingDate, today)}</span> : show.venue}
        </p>
        {because && (
          <div className="mt-1.5 text-sm leading-snug">
            <p className="text-gray-300 line-clamp-2">Because you loved <span className="font-semibold text-white">{because.title}</span></p>
            <p className="text-gray-400">Both: {inSentence(because.share)}</p>
          </div>
        )}
        <PickActions show={show} saved={saved} />
      </div>
      <div className="flex-shrink-0 w-14 flex flex-col items-center text-xs text-fg-muted text-center leading-tight">
        <ScoreBadge size="xs" score={show.score} category={show.category} />
        <p className="mt-1">Critics</p>
        {show.grade && <p className="mt-1.5">Audience <span className="block font-bold text-white">{show.grade}</span></p>}
      </div>
    </li>
  );
}

function PickActions({ show, saved }: { show: PickShow; saved: boolean }) {
  const { user, isAuthenticated } = useAuth();
  const { toggleLocal } = useLocalWatchlist();
  const { addToWatchlist, removeFromWatchlist } = useWatchlist(user?.id ?? null);
  const { showToast } = useToastSafe();
  const [busy, setBusy] = useState(false);

  const toggleSave = async () => {
    if (!isAuthenticated) { toggleLocal(show.id, 'picks'); return; }
    if (busy) return;
    setBusy(true);
    try {
      await (saved ? removeFromWatchlist(show.id) : addToWatchlist(show.id));
      showToast(saved ? 'Removed from To See' : 'Added to To See', 'success', TOAST_GROUP);
    } catch {
      showToast('Couldn’t save that. Please try again.', 'error');
    } finally {
      setBusy(false);
    }
  };
  const dismiss = () => {
    setPick('dismissed', show.id, true);
    trackUgc('picks_dismissed', { show_id: show.id });
    showToast(
      <span className="flex items-center justify-between gap-3">
        <span className="min-w-0 line-clamp-2 break-words">We won’t suggest {show.title} again</span>
        <button type="button" onClick={() => setPick('dismissed', show.id, false)} className="shrink-0 font-bold">Undo</button>
      </span>,
      'success',
      TOAST_GROUP,
    );
  };

  return (
    <div className="flex flex-wrap items-center gap-1 sm:gap-1.5 mt-2">
      <button type="button" aria-pressed={saved} aria-label={`To See: ${show.title}`} disabled={busy} onClick={() => void toggleSave()} className={`${CHIP} ${saved ? 'bg-brand/10 ring-brand text-brand' : CHIP_OFF}`}>
        <svg className="w-3.5 h-3.5" fill={saved ? 'currentColor' : 'none'} viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2} aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M6 3h12v18l-6-4.5L6 21z" /></svg>
        To See
      </button>
      <Link href={`/show/${show.slug}${isAuthenticated ? '?rate=1' : ''}`} aria-label={`Seen it: rate ${show.title}`} className={`${CHIP} ${CHIP_OFF}`}>Seen it</Link>
      <button type="button" aria-label={`Skip ${show.title}: not for me`} onClick={dismiss} className="tap-compact h-8 px-1 text-sm text-gray-400 underline decoration-white/30 underline-offset-4 hover:text-white transition-colors whitespace-nowrap">Skip</button>
    </div>
  );
}

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9 ]/g, '');

function Starter({ past, taste, loved, onDone }: { past: PastShow[]; taste: Taste; loved: number; onDone: () => void }) {
  const [query, setQuery] = useState('');
  const q = plain(query).trim();
  const list = q ? past.filter((p) => plain(p.title).includes(q)).slice(0, 24) : past.filter((p) => p.starter);
  const tapped = new Set(taste.loved);
  return (
    <section>
      <SectionBand title="Tap the ones you loved" as="h2" />
      <input
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder="Search well-known shows"
        aria-label="Search well-known shows"
        className="w-full h-11 px-4 mb-3 rounded-xl bg-surface-raised border border-white/10 text-base text-white placeholder:text-fg-muted focus:outline-none focus:border-brand"
      />
      {list.length === 0 && <p className="text-sm text-gray-400 mb-3" role="status">Not one of the well-known shows we can match. Try another.</p>}
      <ul className="grid grid-cols-3 sm:grid-cols-5 gap-x-2 gap-y-3">
        {list.map((p) => {
          const id = p.here[0] ?? p.ids[0];
          const stars = ratedStars(p, taste.ratings);
          const on = stars ? stars >= LOVED_FROM : p.ids.some((x) => tapped.has(x));
          return (
            <li key={id}>
              <button
                type="button"
                aria-pressed={on}
                disabled={stars > 0}
                onClick={() => { (on ? p.ids.filter((x) => tapped.has(x)) : [id]).forEach((x) => setPick('loved', x, !on)); }}
                className="w-full text-left group"
              >
                <span className={`relative block rounded-lg overflow-hidden aspect-[2/3] bg-surface-overlay ${on ? 'ring-2 ring-brand' : ''}`}>
                  <Poster url={p.poster} title={p.title} sizes="(min-width: 640px) 140px, 33vw" />
                  {on && (
                    <span className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-brand text-surface flex items-center justify-center">
                      <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3.5} aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 12.5l4.5 4.5L19 7.5" /></svg>
                    </span>
                  )}
                </span>
                <span className="block mt-1.5 text-sm font-semibold text-white leading-tight line-clamp-2 break-words">{p.title}</span>
                {stars > 0 && <span className="block text-xs text-fg-muted">You gave it {stars}★</span>}
              </button>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-fg-muted mt-4">Your taps stay on this device and don’t change your diary.</p>
      <div className="fixed bottom-0 inset-x-0 z-30 bg-surface-raised border-t border-white/10 pb-[env(safe-area-inset-bottom)]">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 py-3 flex items-center justify-between gap-3">
          {loved === 0 && <button type="button" onClick={onDone} className="h-11 text-sm text-left text-gray-300 underline decoration-white/30 underline-offset-4 hover:text-white transition-colors">Just show top shows</button>}
          <span className={`text-sm text-gray-300 ${loved === 0 ? 'sr-only' : ''}`} aria-live="polite">{loved === 0 ? 'Pick at least one' : loved < ENOUGH_LOVED ? `${loved} loved so far. More helps.` : `${loved} loved so far`}</span>
          <button type="button" onClick={onDone} disabled={loved === 0} className="h-11 px-5 shrink-0 whitespace-nowrap rounded-pill bg-brand text-surface font-bold text-sm disabled:bg-white/10 disabled:text-gray-400">Show my picks</button>
        </div>
      </div>
    </section>
  );
}
