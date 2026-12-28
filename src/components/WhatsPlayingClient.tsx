'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import BrowseListClient, { type BrowseShow } from '@/components/BrowseListClient';
import { ToggleBar } from '@/components/show-cards';
import { safeReplaceState } from '@/lib/safe-replace-state';
import { nyToday, stripDays, playingOn, curtainLabel, parseDay, urlDayAction, lastPickableDay, slotForParsed, pickedDay, scheduledOn, type PlayingIndex } from '@/lib/whats-playing';

// Pick-a-date page (BRO-9584). "Today" is read in the visitor's browser in New
// York time after mount, never frozen at build time: the server renders the same
// neutral shell for everyone, so a page built at 11pm shows the right day at 9am.

type Slot = 'any' | 'm' | 'e';
type Market = 'broadway' | 'off-broadway';

const SLOT_OPTIONS: { value: Slot; label: string }[] = [
  { value: 'any', label: 'Any time' },
  { value: 'm', label: 'Matinee' },
  { value: 'e', label: 'Evening' },
];
const MARKET_OPTIONS: { value: Market; label: string }[] = [
  { value: 'broadway', label: 'Broadway' },
  { value: 'off-broadway', label: 'Off-Broadway' },
];
// One sort (best reviewed first, as the page says): no sort row, one less control on a phone.
const AVAILABLE_SORTS: 'score'[] = ['score'];

// Chips are built from a plain UTC date so the weekday never shifts with the visitor's zone.
const chipWeekday = (day: string) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
// A day in another year carries the year ("Saturday, July 10, 2027").
const longDay = (day: string, today?: string | null) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', ...(today && today.slice(0, 4) !== day.slice(0, 4) ? { year: 'numeric' } : {}), timeZone: 'UTC' });

// `preset` is a phrase from a day landing page ("monday", "tonight"); the ?day= link wins when both exist.
export default function WhatsPlayingClient({ shows, indexes, preset }: { shows: BrowseShow[]; indexes: Record<Market, PlayingIndex>; preset?: string }) {
  const [today, setToday] = useState<string | null>(null);
  const [day, setDay] = useState<string | null>(null);
  const [slot, setSlot] = useState<Slot>(preset === 'tonight' ? 'e' : 'any');
  const linkSlotRead = useRef(false);
  const [market, setMarket] = useState<Market>('broadway');

  // Read the New York date after mount, and again when the tab comes back (a tab left open past midnight).
  useEffect(() => {
    const read = () => {
      const t = nyToday(new Date());
      setToday(t);
      // First read: a shared ?day= link or the landing page's preset; anything invalid or out of range is just today.
      let fromLink: string | null = null;
      try { fromLink = new URLSearchParams(window.location.search).get('day'); } catch { /* no URL access */ }
      // A ?day= link wins; an invalid or out-of-range one means today, not the preset.
      const wanted = fromLink !== null ? parseDay(fromLink, t, { allowIso: true }) : preset ? parseDay(preset, t) : null;
      // Keep the visitor's pick unless it is now in the past (tab left open past midnight).
      setDay(d => (d !== null ? (d < t ? t : d) : wanted ? wanted.day : t));
      // A ?day=tonight link starts on evening performances, like the /tonight page does.
      if (!linkSlotRead.current) {
        linkSlotRead.current = true;
        if (fromLink !== null && slotForParsed(wanted) === 'e') setSlot('e');
      }
    };
    read();
    const onVisible = () => { if (document.visibilityState === 'visible') read(); };
    document.addEventListener('visibilitychange', onVisible);
    // A tab left open and visible across midnight: check the New York date once a minute.
    const timer = setInterval(read, 60_000);
    return () => { document.removeEventListener('visibilitychange', onVisible); clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Picking a day updates the address so the page can be shared (today is the plain page).
  useEffect(() => {
    if (!day || !today) return;
    try {
      const url = new URL(window.location.href);
      const action = urlDayAction({ day, today, presetDay: (preset && parseDay(preset, today)?.day) || null, hasParam: url.searchParams.has('day') });
      if (action === 'none') return;
      if (action === 'delete') url.searchParams.delete('day'); else url.searchParams.set('day', day);
      safeReplaceState(url.pathname + url.search + url.hash, window.history.state);
    } catch { /* sharing the link is a convenience, never an error */ }
  }, [day, today, preset]);

  const index = indexes[market];
  const result = useMemo(() => (day ? playingOn(index, day, slot) : null), [index, day, slot]);
  const byId = useMemo(() => new Map(shows.map(s => [s.id, s])), [shows]);
  const inMarket = (s: BrowseShow | undefined): s is BrowseShow => !!s && (s.category ?? 'broadway') === market;

  const strip = today ? stripDays(today) : [];
  // A date picked beyond the strip lights the "Later" tile instead.
  const later = !!day && strip.length > 0 && !strip.includes(day);

  const { listed, metaSlots, unposted, noTimes } = useMemo(() => {
    const out: BrowseShow[] = [];
    const meta: Record<string, React.ReactNode> = {};
    // Times not posted for this day (far ahead, BRO-9793): list the shows scheduled to be running then.
    if (day && result?.status === 'not-posted') {
      for (const show of scheduledOn(shows.filter(inMarket), day)) {
        out.push(show);
        meta[show.id] = <span className="text-fg-muted">Times not posted yet</span>;
      }
      return { listed: out, metaSlots: meta, unposted: [] as BrowseShow[], noTimes: out.length };
    }
    for (const row of result?.playing ?? []) {
      const show = byId.get(row.id);
      if (!inMarket(show)) continue;
      out.push(show);
      meta[show.id] = (
        <span className="text-gray-200 font-medium">{curtainLabel(row.m, row.e, slot)}</span>
      );
    }
    const un = (result?.unposted ?? []).map(id => byId.get(id)).filter(inMarket);
    // Far ahead only some shows have posted times: list the other running shows as cards too, each marked.
    if (later && slot === 'any') {
      for (const show of un) {
        out.push(show);
        meta[show.id] = <span className="text-fg-muted">Times not posted yet</span>;
      }
      return { listed: out, metaSlots: meta, unposted: [] as BrowseShow[], noTimes: un.length };
    }
    return { listed: out, metaSlots: meta, unposted: un, noTimes: 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result, byId, market, slot, shows, day, later]);

  const notPosted = result?.status === 'not-posted';
  // A far-off pick lights the "Later" tile at the end of the strip: scroll it into view so a phone shows the picked day.
  const stripRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = stripRef.current;
    if (later && el) el.scrollTo({ left: el.scrollWidth });
  }, [later, day]);
  // The time-of-day toggle is hidden on such a day: drop a filter the visitor can no longer see, so a later day
  // does not come back quietly filtered to matinees or evenings.
  useEffect(() => {
    if (notPosted) setSlot(s => (s === 'any' ? s : 'any'));
  }, [notPosted]);

  return (
    <div>
      <div className="mb-4">
        <div
          ref={stripRef}
          className="flex gap-2 overflow-x-auto pb-2 -mx-4 px-4 sm:mx-0 sm:px-0"
          style={{ scrollbarWidth: 'none' }}
          role="group"
          aria-label="Pick a day"
        >
          {(strip.length ? strip : Array.from({ length: 14 }, () => null)).map((d, i) => {
            const on = d !== null && d === day;
            return (
              <button
                key={d ?? i}
                type="button"
                disabled={d === null}
                aria-pressed={on}
                onClick={() => d && setDay(d)}
                className={`flex-shrink-0 w-14 py-2 rounded-xl border text-center transition-colors ${on ? 'bg-cta text-white text-shadow-cta border-transparent' : 'bg-surface-raised border-white/10 text-gray-300 hover:border-white/20'}`}
              >
                <span className={`block text-[11px] font-semibold uppercase tracking-wider ${on ? '' : 'text-fg-muted'}`}>{d === null ? '\u00a0' : i === 0 ? 'Today' : chipWeekday(d)}</span>
                <span className="block text-lg font-bold leading-tight">{d === null ? '\u00a0' : Number(d.slice(8))}</span>
              </button>
            );
          })}
          <label className={`relative flex-shrink-0 w-14 py-2 rounded-xl border text-center cursor-pointer transition-colors ${later ? 'bg-cta text-white text-shadow-cta border-transparent' : 'border-white/10 bg-surface-raised text-gray-300 hover:border-white/20'}`}>
            <span className={`block text-[11px] font-semibold uppercase tracking-wider ${later ? '' : 'text-fg-muted'}`}>{later && day ? new Date(`${day}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', timeZone: 'UTC' }) : 'Later'}</span>
            {later && day ? <span className="block text-lg font-bold leading-tight">{Number(day.slice(8))}</span> : <svg className="w-5 h-5 mx-auto mt-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.8} d="M8 7V3m8 4V3M4 11h16M5 5h14a1 1 0 011 1v13a1 1 0 01-1 1H5a1 1 0 01-1-1V6a1 1 0 011-1z" /></svg>}
            <input
              type="date"
              aria-label="Pick a later date"
              min={today ?? undefined}
              max={today ? lastPickableDay(today) : undefined}
              value={day ?? ''}
              disabled={!today}
              onChange={e => { const d = today ? pickedDay(e.target.value, today) : null; if (d) setDay(d); }}
              onClick={e => { try { e.currentTarget.showPicker?.(); } catch { /* the browser opens its own picker */ } }}
              className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 mt-1">
          <ToggleBar variant="pill" size="compact" ariaLabel="Market" options={MARKET_OPTIONS} value={market} onChange={setMarket} />
          {/* No posted times that day: a matinee/evening filter would change nothing. */}
          {!notPosted && <ToggleBar variant="pill" size="compact" ariaLabel="Time of day" options={SLOT_OPTIONS} value={slot} onChange={setSlot} />}
        </div>
        {day && notPosted && listed.length > 0 && (
          <p className="text-sm text-gray-300 mt-3" aria-live="polite">
            Times for {longDay(day, today)} are not posted yet. <span className="font-semibold text-white">{listed.length} {listed.length === 1 ? 'show is' : 'shows are'}</span> scheduled to be running.
          </p>
        )}
        {day && !notPosted && noTimes > 0 && (
          <p className="text-sm text-gray-300 mt-3" aria-live="polite">
            <span className="font-semibold text-white">{listed.length} {listed.length === 1 ? 'show is' : 'shows are'}</span> scheduled to be running on {longDay(day, today)}. {listed.length - noTimes} {listed.length - noTimes === 1 ? 'has' : 'have'} performances posted so far.
          </p>
        )}
        <p className={`sr-only text-sm text-gray-300 mt-3 ${notPosted || noTimes > 0 ? '' : 'sm:not-sr-only sm:min-h-[1.25rem]'}`} aria-live="polite">
          {day && !notPosted && noTimes === 0 && (
            <>
              <span className="font-semibold text-white">{listed.length} {listed.length === 1 ? 'show' : 'shows'}</span>
              {slot === 'm' ? ' with a matinee' : slot === 'e' ? ' with an evening performance' : unposted.length > 0 ? ' with posted times' : ''} on {longDay(day, today)}
              {unposted.length > 0 && <span className="text-fg-muted">, plus {unposted.length} more running</span>}
            </>
          )}
        </p>
      </div>

      <BrowseListClient
        shows={listed}
        showRanks={false}
        isMixedType={false}
        isMixedStatus={false}
        defaultSort="score"
        hasPerformanceData={false}
        availableSorts={AVAILABLE_SORTS}
        showTypeFilter={false}
        showScoreToggle={false}
        metaSlots={metaSlots}
        emptyState={
          <div className="card p-5 text-center">
            <p className="text-sm sm:text-base text-gray-300">
              {!day
                ? 'Loading the schedule\u2026'
                : notPosted
                  ? `No ${market === 'broadway' ? 'Broadway' : 'Off-Broadway'} show is scheduled for ${longDay(day, today)} yet.`
                  : slot === 'any'
                    ? `No ${market === 'broadway' ? 'Broadway' : 'Off-Broadway'} show has posted times for ${longDay(day, today)}${unposted.length > 0 ? ', but some are running (listed below)' : ''}.`
                    : `No ${market === 'broadway' ? 'Broadway' : 'Off-Broadway'} ${slot === 'm' ? 'matinees' : 'evening performances'} are posted for ${longDay(day, today)}.`}
            </p>
          </div>
        }
      />

      {day && !notPosted && unposted.length > 0 && (
        <details className="mt-4 text-sm text-gray-400">
          <summary className="cursor-pointer hover:text-white transition-colors">
            {unposted.length} more {unposted.length === 1 ? 'show is' : 'shows are'} running; their times are not posted
          </summary>
          <ul className="mt-2 columns-1 sm:columns-2 gap-6">
            {unposted.map(s => (
              <li key={s.id} className="truncate">
                <Link href={`/show/${s.slug}`} className="hover:text-white transition-colors">{s.title}</Link>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  );
}

