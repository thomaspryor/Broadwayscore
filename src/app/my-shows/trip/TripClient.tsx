'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import Breadcrumb from '@/components/Breadcrumb';
import DatePickerButton from '@/components/user/DatePickerButton';
import { Poster, SectionBand } from '@/components/user/upcoming-cards';
import { ScoreBadge, ShowMoreButton, ToggleBar } from '@/components/show-cards';
import { useToastSafe } from '@/components/ui/Toast';
import { useAuth } from '@/contexts/AuthContext';
import { useLocalWatchlist } from '@/hooks/useLocalWatchlist';
import { useWatchlist } from '@/hooks/useWatchlist';
import { getMarketDate } from '@/lib/date-utils';
import { safeReplaceState } from '@/lib/safe-replace-state';
import {
  MAX_TRIP_DAYS, TRIP_CITIES, TRIP_HORIZON_DAYS, buildTrip, defaultCity, normalizeTrip, planFieldsFor, tripChoices,
  type NotPlayingReason, type TripChoice, type TripCity, type TripCityFile, type TripEntry, type TripRow, type TripShow,
} from '@/lib/trip-plan';
import { trackUgc } from '@/lib/ugc-analytics';
import { addDays, dayHref, formatTime } from '@/lib/whats-playing';

// Trip planner (BRO-10206): the To See shows that play on each day of a trip,
// best reviewed first. "Today" is read in the browser, in the city's own time.

type Files = Partial<Record<TripCity, TripCityFile>>;
type PlanFields = Pick<TripEntry, 'planned_date' | 'time_slot' | 'curtain_time'>;

/** A day lists this many shows before "Show more". */
const ROWS_PER_DAY = 6;
/** Trips this long get the row of days to jump between. */
const JUMP_FROM_DAYS = 3;
const TOAST_GROUP = 'trip-plan';
/** ?mock=1 on localhost: shows to lay out without an account (visual QA only). */
const MOCK_IDS: Record<TripCity, number[]> = { 'new-york': [0, 2, 5, 9, 14, 20, 31, 44, 90, 130], london: [0, 3, 6, 11, 17, 29, 60, 120] };

const planOf = (e: PlanFields): PlanFields => ({ planned_date: e.planned_date, time_slot: e.time_slot, curtain_time: e.curtain_time });
const cityToday = (city: TripCity) => getMarketDate(city === 'london' ? 'west-end' : 'broadway');
const utcNoon = (day: string) => new Date(`${day}T12:00:00Z`);
const shortDay = (day: string) => utcNoon(day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: 'UTC' });
const shortDate = (day: string, today: string) => utcNoon(day).toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(day.slice(0, 4) !== today.slice(0, 4) ? { year: 'numeric' as const } : {}), timeZone: 'UTC' });
const fromDevice = (e: { showId: string }): TripEntry => ({ show_id: e.showId, planned_date: null, time_slot: null, curtain_time: null });
const lastTripDay = (today: string) => addDays(today, TRIP_HORIZON_DAYS);
const isCity = (v: string | null): v is TripCity => TRIP_CITIES.some((c) => c.value === v);
const choiceLabel = (c: TripChoice) => (c.time ? formatTime(c.time) : c.slot === 'matinee' ? 'Matinee' : c.slot === 'evening' ? 'Evening' : 'Planned');

/** "Thu, Jan 7 at 7:00 PM" */
const plannedWhen = (day: string, c: TripChoice) => `${shortDay(day)}${c.time ? ` at ${formatTime(c.time)}` : ''}`;

function reasonText(reason: NotPlayingReason, today: string): string {
  if (reason.kind === 'opens') return `Starts ${shortDate(reason.date, today)}`;
  if (reason.kind === 'closed') return `${reason.date < today ? 'Closed' : 'Closes'} ${shortDate(reason.date, today)}`;
  return 'No performances on these dates';
}

export default function TripClient() {
  const { user, isAuthenticated, loading: authLoading, showSignIn } = useAuth();
  const { watchlist, error: watchlistError, getWatchlist, updatePerformance } = useWatchlist(user?.id ?? null);
  const { localList } = useLocalWatchlist();
  const { showToast } = useToastSafe();

  const [files, setFiles] = useState<Files>({});
  const [filesFailed, setFilesFailed] = useState(false);
  const [listLoaded, setListLoaded] = useState(false);
  const [mock, setMock] = useState<TripEntry[] | null>(null);
  const [isMock, setIsMock] = useState(false);
  const [city, setCity] = useState<TripCity | null>(null);
  const [trip, setTrip] = useState<{ from: string; to: string } | null>(null);
  const [saving, setSaving] = useState<ReadonlySet<string>>(new Set());

  const loadFiles = useCallback(async () => {
    setFilesFailed(false);
    const got = await Promise.all(TRIP_CITIES.map(async ({ value }) => {
      try {
        const res = await fetch(`/data/trip/${value}.json`);
        return res.ok ? ([value, (await res.json()) as TripCityFile] as const) : null;
      } catch { return null; }
    }));
    const ok = got.filter((x): x is NonNullable<typeof x> => x !== null);
    setFiles(Object.fromEntries(ok));
    if (ok.length < TRIP_CITIES.length) setFilesFailed(true);
  }, []);

  // First read of the link, after mount so the server and the browser render the same shell.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const wanted = q.get('city');
    if (isCity(wanted)) setCity(wanted);
    const today = cityToday(isCity(wanted) ? wanted : 'new-york');
    setTrip(normalizeTrip({ from: q.get('from'), to: q.get('to') }, today, lastTripDay(today)));
    if (window.location.hostname === 'localhost' && q.get('mock') === '1') setIsMock(true);
    void loadFiles();
  }, [loadFiles]);

  useEffect(() => {
    if (!isAuthenticated || !user) return;
    let live = true;
    void getWatchlist().finally(() => { if (live) setListLoaded(true); });
    return () => { live = false; };
  }, [isAuthenticated, user, getWatchlist]);

  useEffect(() => {
    if (!isMock || mock || !files['new-york'] || !files.london) return;
    setMock(TRIP_CITIES.flatMap(({ value }) => MOCK_IDS[value].map((i) => files[value]!.shows[i]).filter(Boolean)
      .map((s) => ({ show_id: s.id, planned_date: null, time_slot: null, curtain_time: null }))));
  }, [isMock, mock, files]);

  const signedOut = !isMock && !authLoading && !isAuthenticated;
  const entries: TripEntry[] | null = useMemo(() => {
    if (isMock) return mock;
    if (authLoading) return null;
    if (!isAuthenticated) return localList.map(fromDevice);
    if (!listLoaded) return null;
    // Just signed in: the shows saved on this device are still moving into the account.
    if (watchlist.length === 0) return localList.map(fromDevice);
    return watchlist;
  }, [isMock, mock, authLoading, isAuthenticated, localList, listLoaded, watchlist]);

  const filesReady = Object.keys(files).length > 0;
  // A city's "today" can be a day ahead of the other's, so the dates are checked again with it.
  const changeCity = useCallback((next: TripCity) => {
    setCity(next);
    const day = cityToday(next);
    setTrip((t) => (t ? normalizeTrip(t, day, lastTripDay(day), t) : t));
  }, []);
  // Without a city in the link, start in the one that holds more of their shows.
  useEffect(() => {
    if (city || !entries || !filesReady) return;
    changeCity(defaultCity(entries, files));
  }, [city, entries, files, filesReady, changeCity]);

  const today = cityToday(city ?? 'new-york');

  // The address keeps the trip, so a reload, a shared link or the sign-in round trip comes back to it.
  useEffect(() => {
    if (!city || !trip) return;
    const url = new URL(window.location.href);
    url.searchParams.set('city', city);
    url.searchParams.set('from', trip.from);
    url.searchParams.set('to', trip.to);
    safeReplaceState(url.pathname + url.search, window.history.state);
  }, [city, trip]);

  const file = city ? files[city] : undefined;
  const plan = useMemo(
    () => (file && entries && trip ? buildTrip(file, entries, trip, today) : null),
    [file, entries, trip, today],
  );

  const tracked = useRef('');
  useEffect(() => {
    if (!plan || !city || !trip || isMock) return;
    const key = `${city}|${trip.from}|${trip.to}`;
    if (tracked.current === key) return;
    tracked.current = key;
    trackUgc('trip_viewed', { city, days: plan.days.length, playing: plan.playingCount, signed_in: isAuthenticated });
  }, [plan, city, trip, isMock, isAuthenticated]);

  const changeDates = (next: { from?: string; to?: string }) => {
    setTrip((t) => (t ? normalizeTrip({ ...t, ...next }, today, lastTripDay(today), t) : t));
  };

  const save = useCallback(async (showId: string, fields: PlanFields) => {
    if (isMock) setMock((m) => m && m.map((e) => (e.show_id === showId ? { ...e, ...fields } : e)));
    else await updatePerformance(showId, fields);
  }, [isMock, updatePerformance]);

  const latest = useRef(entries);
  useEffect(() => { latest.current = entries; }, [entries]);

  const pick = async (row: TripRow, day: string, choice: TripChoice) => {
    const id = row.show.id;
    if (signedOut) {
      showSignIn('watchlist', 'trip_planner', { returnTo: window.location.pathname + window.location.search });
      return;
    }
    const entry = entries?.find((e) => e.show_id === id);
    if (!entry || saving.has(id)) return;
    if (!isMock && watchlist.length === 0) {
      // Only the shows saved on this device so far: the account has no row to write to yet.
      showToast('Still adding your saved shows to your account. Try again in a moment.', 'error');
      return;
    }
    const before = planOf(entry);
    const fields = planFieldsFor(day, choice);
    // One plan per show: a time on another day takes the place of the earlier one, and the message says so.
    const moved = !!before.planned_date && before.planned_date !== day;
    setSaving((s) => new Set(s).add(id));
    try {
      await save(id, fields);
      trackUgc('trip_time_picked', { show_id: id, cleared: !fields.planned_date });
      const undo = () => {
        // An older toast can still be up: it only takes back its own pick.
        const now = latest.current?.find((e) => e.show_id === id);
        if (!now || JSON.stringify(planOf(now)) !== JSON.stringify(fields)) return;
        save(id, before).then(
          () => showToast(before.planned_date ? 'Your earlier plan is back' : 'Plan removed', 'success', TOAST_GROUP),
          () => showToast('Couldn’t undo that. Please try again.', 'error'),
        );
      };
      showToast(
        <span className="flex items-center justify-between gap-3">
          <span className="min-w-0">
            <span className="line-clamp-2 break-words">{fields.planned_date ? `${moved ? 'Moved' : 'Planned'}: ${row.show.title}` : 'Plan removed'}</span>
            {fields.planned_date && <span className="block font-normal">{plannedWhen(day, choice)}</span>}
          </span>
          <button type="button" onClick={undo} className="shrink-0 font-bold">Undo</button>
        </span>,
        'success',
        TOAST_GROUP,
      );
    } catch {
      showToast('Couldn’t save that. Please try again.', 'error');
    } finally {
      setSaving((s) => new Set([...s].filter((x) => x !== id)));
    }
  };

  const cityLabel = TRIP_CITIES.find((c) => c.value === city)?.label ?? '';
  const loadFailed = (filesFailed && (!filesReady || (!!city && !file))) || (!isMock && isAuthenticated && listLoaded && !!watchlistError && watchlist.length === 0);

  return (
    <div className="ph-mask max-w-3xl mx-auto px-4 sm:px-6 pt-4 sm:pt-8 pb-12" data-testid="trip-planner" data-ready={plan ? 'true' : undefined}>
      <Breadcrumb className="mb-3" items={[{ label: 'To See', href: '/my-shows?tab=watchlist' }, { label: 'Plan a trip' }]} />
      <h1 className="text-3xl sm:text-4xl leading-tight font-bold text-white mb-1">Plan a trip</h1>
      <p className="text-sm text-gray-400 mb-4">Pick your dates to see which of your To See shows play each day, best reviewed first.</p>

      <div className="flex flex-col sm:flex-row sm:items-end gap-3 mb-4">
        <ToggleBar variant="pill" size="compact" ariaLabel="City" options={TRIP_CITIES as { value: TripCity; label: string }[]} value={city ?? 'new-york'} onChange={changeCity} />
        <div className="grid grid-cols-2 gap-2 sm:flex sm:ml-auto">
          <DateField label="From" value={trip?.from ?? ''} min={today} max={lastTripDay(today)} onChange={(from) => changeDates({ from })} />
          <DateField label="To" value={trip?.to ?? ''} min={trip?.from ?? today} max={trip ? addDays(trip.from, MAX_TRIP_DAYS - 1) : undefined} onChange={(to) => changeDates({ to })} />
        </div>
      </div>

      {loadFailed ? (
        <div className="card p-5 text-center">
          <p className="text-sm text-gray-300 mb-3">Couldn’t load your trip. Check your connection and try again.</p>
          <button type="button" className="toolbar-control" onClick={() => { void loadFiles(); if (isAuthenticated) void getWatchlist(true); }}>Try again</button>
        </div>
      ) : !plan || !trip ? (
        <div aria-hidden="true" className="animate-pulse space-y-3">
          {[1, 2, 3].map((i) => <div key={i} className="h-24 rounded-xl bg-surface-raised" />)}
        </div>
      ) : entries!.length === 0 ? (
        <div className="card p-5 text-center">
          <p className="text-base font-semibold text-white mb-1">Your To See list is empty</p>
          <p className="text-sm text-gray-400 mb-4">Save the shows you want to see, then come back to fit them into your trip.</p>
          <div className="flex justify-center gap-2">
            <Link href={city === 'london' ? '/west-end' : '/'} className="toolbar-control">Find shows</Link>
            {signedOut && (
              <button type="button" className="toolbar-control" onClick={() => showSignIn('generic', 'trip_planner', { returnTo: window.location.pathname + window.location.search })}>Sign in</button>
            )}
          </div>
        </div>
      ) : (
        <>
          <p className="text-sm text-gray-300 mb-4" aria-live="polite">
            <Summary playing={plan.playingCount} inCity={plan.cityCount} elsewhere={plan.elsewhere.length} city={cityLabel} oneDay={trip.from === trip.to} />
          </p>
          {plan.playingCount > 0 && plan.days.length >= JUMP_FROM_DAYS && <DayJump days={plan.days} />}
          {plan.cityCount > 0 && plan.days.map(({ day, rows, unknown }) => (
            <DaySection key={`${city}-${day}`} day={day} rows={rows} unknown={unknown} city={city!} busy={saving} onPick={pick} />
          ))}
          <ShowNotes
            title="Running, times not posted yet"
            items={plan.unposted.map(({ show, partial }) => ({ show, note: partial ? 'Not posted for every day of your trip' : 'Check back closer to your trip' }))}
          />
          <ShowNotes
            title="Planned for another date"
            items={plan.elsewhere.map(({ show, date }) => ({ show, note: shortDate(date, today) }))}
          />
          <ShowNotes
            title="Not playing on your dates"
            items={plan.notPlaying.map(({ show, reason }) => ({ show, note: reasonText(reason, today) }))}
          />
        </>
      )}
    </div>
  );
}

function Summary({ playing, inCity, elsewhere, city, oneDay }: { playing: number; inCity: number; elsewhere: number; city: string; oneDay: boolean }) {
  const when = oneDay ? 'this day' : 'these dates';
  if (inCity === 0) return <>None of the shows left on your To See list have dates in {city}.</>;
  if (playing === 0) return <>{elsewhere > 0 ? 'Nothing else on your To See list has' : 'None of your To See shows have'} performances posted in {city} on {when}.</>;
  return (
    <>
      <span className="font-semibold text-white">{playing} of your To See shows</span> {playing === 1 ? 'plays' : 'play'} in {city} on {when}. Tap a time to plan it, and again to remove it. This doesn’t book tickets.
    </>
  );
}

function DateField({ label, value, min, max, onChange }: { label: string; value: string; min?: string; max?: string; onChange: (v: string) => void }) {
  return (
    <div>
      <p className="text-xs font-semibold text-fg-muted mb-1" aria-hidden="true">{label}</p>
      <DatePickerButton
        value={value}
        min={min}
        max={max}
        onChange={(v) => { if (v) onChange(v); }}
        ariaLabel={value ? `${label}: ${shortDay(value)}` : label}
        disabled={!value}
        className="toolbar-control w-full sm:w-36 !justify-start"
      >
        <svg className="w-4 h-4 shrink-0 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2} aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
        </svg>
        <span className="truncate">{value ? shortDay(value) : ' '}</span>
      </DatePickerButton>
    </div>
  );
}

const plannedOn = (rows: readonly TripRow[]) => rows.filter((r) => r.plan).length;

function jumpTo(day: string) {
  const heading = document.getElementById(`day-${day}`);
  if (!heading) return;
  // Focus goes along, so the next Tab or swipe continues in that day.
  heading.tabIndex = -1;
  heading.style.outline = 'none';
  heading.focus({ preventScroll: true });
  heading.closest('section')?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
}

/** The trip's days in a row (the day strip of What's Playing) that stays on screen: tap one to jump to it; a check marks a day with a plan. */
function DayJump({ days }: { days: { day: string; rows: TripRow[] }[] }) {
  return (
    <nav data-sticky-nav aria-label="Days of your trip" data-testid="trip-day-jump" className="sticky top-16 z-20 -mx-4 sm:-mx-6 px-4 sm:px-6 py-2 mb-3 bg-surface overflow-x-auto scrollbar-hide">
      <ul className="flex gap-2 sm:gap-1">
        {days.map(({ day, rows }) => {
          const planned = plannedOn(rows);
          const [weekday, date] = shortDay(day).split(', ');
          return (
            <li key={day} className="shrink-0 sm:shrink sm:flex-1 sm:min-w-[46px] sm:max-w-[72px]">
              <button
                type="button"
                aria-label={`${shortDay(day)}: ${rows.length} ${rows.length === 1 ? 'show' : 'shows'}${planned ? `, ${planned} planned` : ''}`}
                onClick={() => jumpTo(day)}
                className={`flex flex-col items-center justify-center w-14 sm:w-full h-12 rounded-xl border transition-colors hover:border-white/20 ${planned ? 'bg-brand/10 border-brand' : 'bg-surface-raised border-white/10'}`}
              >
                <span className={`flex items-center gap-0.5 text-xs leading-4 font-semibold uppercase tracking-wider ${planned ? 'text-brand' : 'text-fg-muted'}`}>
                  {planned > 0 && <CheckMark className="w-3 h-3" />}
                  {weekday}
                </span>
                <span className={`text-lg leading-6 font-bold ${rows.length ? 'text-white' : 'text-fg-muted'}`}>{date.split(' ')[1]}</span>
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

function CheckMark({ className }: { className: string }) {
  return (
    <svg className={`shrink-0 ${className}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3} aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" d="M5 12.5l4.5 4.5L19 7.5" /></svg>
  );
}

function DaySection({ day, rows, unknown, city, busy, onPick }: {
  day: string;
  rows: TripRow[];
  unknown: boolean;
  city: TripCity;
  busy: ReadonlySet<string>;
  onPick: (row: TripRow, day: string, choice: TripChoice) => void;
}) {
  const [open, setOpen] = useState(false);
  const planned = plannedOn(rows);
  // A planned show is never folded away: the day's "1 planned" has to have something to show.
  // Once shown for that, it stays until the page reloads: removing the plan must not pull the row from under the finger.
  const [kept, setKept] = useState<ReadonlySet<string>>(new Set());
  const unkept = rows.filter((r) => r.plan && !kept.has(r.show.id)).map((r) => r.show.id);
  if (unkept.length) setKept(new Set([...kept, ...unkept]));
  const first = rows.filter((r, i) => i < ROWS_PER_DAY || r.plan || kept.has(r.show.id));
  const shown = open ? rows : first;
  return (
    <section className="mb-5 scroll-mt-32" aria-labelledby={`day-${day}`} data-testid="trip-day">
      <SectionBand title={shortDay(day)} id={`day-${day}`} as="h2" count={rows.length || undefined} noun="show" hint={planned > 0 && <span className="ml-2 text-brand normal-case tracking-normal">{planned} planned</span>} />
      {rows.length === 0 ? (
        <p className="text-sm text-gray-400">
          {unknown ? 'No times posted for your shows on this day yet.' : 'None of your shows play this day.'}
          {/* The what's-playing page covers New York only. */}
          {city === 'new-york' && <> <Link href={dayHref(day)} className="text-brand hover:underline">See everything that does</Link></>}
        </p>
      ) : (
        <ul className="space-y-4">
          {shown.map((row) => <ShowRow key={row.show.id} row={row} day={day} busy={busy.has(row.show.id)} onPick={onPick} />)}
        </ul>
      )}
      {rows.length > first.length && (
        <ShowMoreButton className="mt-3" expanded={open} onToggle={() => setOpen((o) => !o)} moreLabel={`Show ${rows.length - first.length} more`} />
      )}
    </section>
  );
}

function ShowRow({ row, day, busy, onPick }: { row: TripRow; day: string; busy: boolean; onPick: (row: TripRow, day: string, choice: TripChoice) => void }) {
  const { show } = row;
  const choices = tripChoices(row);
  return (
    <li className="flex items-start gap-3" data-testid="trip-row">
      <Link href={`/show/${show.slug}`} tabIndex={-1} aria-hidden="true" className="relative flex-shrink-0 w-12 h-[72px] rounded-lg overflow-hidden bg-surface-overlay">
        <Poster url={show.poster} sizes="48px" />
      </Link>
      <div className="flex-1 min-w-0">
        <Link // design-lint-ok[clamped-link]: globals.css gives links in a list item no 44px minimum height, so the title sits right on its line
          href={`/show/${show.slug}`} className="font-bold text-white text-base leading-tight line-clamp-2 break-words hover:text-brand transition-colors">{show.title}</Link>
        {/* The plan takes the theater's line rather than adding one, so rows keep their height when a time is tapped. */}
        <p className={`text-xs truncate mt-0.5 ${row.plannedFor ? 'text-brand' : 'text-fg-muted'}`}>{row.plannedFor ? `Planned for ${shortDay(row.plannedFor)}` : show.venue}</p>
        <div className={`flex flex-wrap gap-2 mt-2 ${busy ? 'opacity-60' : ''}`}>
          {choices.map((c) => (
            <button
              key={`${c.slot}-${c.time}`}
              type="button"
              aria-pressed={c.picked}
              disabled={busy}
              aria-label={`Plan ${show.title}, ${shortDay(day)}, ${choiceLabel(c)}`}
              onClick={() => onPick(row, day, c)}
              className={`tap-compact inline-flex items-center gap-1 h-8 px-3 rounded-badge text-sm font-semibold ring-1 ring-inset transition-colors ${c.picked ? 'bg-brand/10 ring-brand text-brand' : 'bg-white/[0.06] ring-white/10 text-white hover:bg-white/10'}`}
            >
              {c.picked && <CheckMark className="w-3.5 h-3.5" />}
              {choiceLabel(c)}
            </button>
          ))}
        </div>
      </div>
      <ScoreBadge size="xs" score={show.score ?? null} reviewCount={show.score === undefined ? 0 : undefined} status={show.status} category={show.category} />
    </li>
  );
}

/** A quiet list under the days: shows with nothing to tap, each with the reason. */
function ShowNotes({ title, items }: { title: string; items: { show: TripShow; note: string }[] }) {
  if (items.length === 0) return null;
  return (
    <section className="mt-6">
      <SectionBand title={title} as="h2" count={items.length} noun="show" />
      <ul>
        {items.map(({ show, note }) => (
          <li key={show.id} className="flex items-baseline justify-between gap-3 text-sm">
            <Link href={`/show/${show.slug}`} className="min-w-0 truncate py-3 font-semibold text-gray-200 hover:text-white transition-colors">{show.title}</Link>
            <span className="shrink-0 text-xs text-fg-muted">{note}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
