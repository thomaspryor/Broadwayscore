'use client';

import { useState, useMemo, useEffect } from 'react';
import type { ShowSchedule, WeekSchedule } from '@/lib/data-types';
import TicketLink from '@/components/TicketLink';
import type { TicketLinkData } from '@/lib/ticket-utils';
import type { TodayTixShowtimeData } from '@/lib/data-showtimes';
import { BOOKING_MAX_AGE_MS, isBookingFeedCurrent } from '@/lib/booking-freshness';
import { getCurrencySymbol } from '@/lib/market-utils';
// Extracted to src/lib/calendar so the showtime picker formats clock times
// identically to this grid (it reads its suggestions from the same data).
import {
  formatTime,
  parseYyyymmdd as parseMonday,
  addDaysToYyyymmdd as getMondayPlusDayDate,
} from '@/lib/calendar';

interface ShowtimesCardProps {
  schedule: ShowSchedule;
  currentMonday: string;
  showStatus: string;
  ticketLinks?: TicketLinkData[];
  todaytixShowtimes?: TodayTixShowtimeData & { importedAt?: number };
  showName?: string;
  showId?: string;
  showSlug?: string;
  market?: string;
  venue?: string;
}

const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** Format date range: "Mar 9–15" or "Mar 30 – Apr 5" */
function formatWeekRange(monday: Date): string {
  const sunday = new Date(monday);
  sunday.setDate(monday.getDate() + 6);
  const monMonth = monday.toLocaleDateString('en-US', { month: 'short' });
  const sunMonth = sunday.toLocaleDateString('en-US', { month: 'short' });
  if (monMonth === sunMonth) {
    return `${monMonth} ${monday.getDate()}–${sunday.getDate()}`;
  }
  return `${monMonth} ${monday.getDate()} – ${sunMonth} ${sunday.getDate()}`;
}

/** Get the week label: "This Week", "Next Week", or date range */
function getWeekLabel(mondayStr: string, currentMonday: string): string {
  if (mondayStr === currentMonday) return 'This Week';
  const current = parseMonday(currentMonday);
  const target = parseMonday(mondayStr);
  const diffDays = Math.round((target.getTime() - current.getTime()) / (1000 * 60 * 60 * 24));
  if (diffDays === 7) return 'Next Week';
  return `Week of ${formatWeekRange(target)}`;
}

/** Get today's day index (0=Mon, 6=Sun) or -1 if not in this week */
function getTodayIndex(mondayStr: string, now: Date): number {
  const monday = parseMonday(mondayStr);
  const today = new Date(now);
  today.setHours(0, 0, 0, 0);
  const diff = Math.round((today.getTime() - monday.getTime()) / (1000 * 60 * 60 * 24));
  if (diff >= 0 && diff <= 6) return diff;
  return -1;
}

export default function ShowtimesCard({ schedule, currentMonday, showStatus, ticketLinks, todaytixShowtimes, showName, showId, showSlug, market, venue }: ShowtimesCardProps) {
  // Don't render for closed shows or if no weeks data
  const weekKeys = useMemo(() => Object.keys(schedule.weeks).sort(), [schedule.weeks]);

  const [weekIndex, setWeekIndex] = useState(0);

  // Use client-side date for staleness + today highlight (not SSG build time)
  const [clientNow, setClientNow] = useState<Date | null>(null);
  const importedAt = todaytixShowtimes?.importedAt;
  useEffect(() => {
    // A ticket tab can stay open past the lifetime of its imported seat links.
    // Only refresh the clock here. Rendering resolves the current week and seller.
    let timer: ReturnType<typeof setTimeout> | undefined;
    function refresh() {
      clearTimeout(timer);
      const now = new Date();
      setClientNow(now);
      if (importedAt !== undefined && isBookingFeedCurrent(importedAt, now.getTime())) {
        // The final millisecond of the 48-hour window is still valid.
        timer = setTimeout(refresh, importedAt + BOOKING_MAX_AGE_MS + 1 - now.getTime());
      }
    }
    refresh();
    if (importedAt === undefined) return;
    // Browsers can pause timers in background tabs and the back/forward cache.
    window.addEventListener('pageshow', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('pageshow', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [importedAt]);

  // Clamp weekIndex if data changes and current index is out of bounds
  const clampedIndex = Math.min(weekIndex, Math.max(0, weekKeys.length - 1));
  if (clampedIndex !== weekIndex) setWeekIndex(clampedIndex);

  if (showStatus === 'closed' || weekKeys.length === 0 || !currentMonday) return null;

  const selectedMonday = weekKeys[clampedIndex];
  const week: WeekSchedule = schedule.weeks[selectedMonday];
  const weekLabel = getWeekLabel(selectedMonday, currentMonday);
  const weekRange = formatWeekRange(parseMonday(selectedMonday));
  const todayIdx = clientNow ? getTodayIndex(selectedMonday, clientNow) : -1;
  const isAllDark = week.every(day => !day.m && !day.e);

  const staleCheck = clientNow ? (() => {
    const monday = parseMonday(currentMonday);
    const today = new Date(clientNow);
    today.setHours(0, 0, 0, 0);
    return (today.getTime() - monday.getTime()) / (1000 * 60 * 60 * 24) > 10;
  })() : false;

  const canPrev = clampedIndex > 0;
  const canNext = clampedIndex < weekKeys.length - 1;

  // Pick the best ticket link (first in sorted array = highest priority)
  const primaryLink = ticketLinks?.[0];
  const hasTicketLink = !!primaryLink;
  const isTodayTixPrimary = primaryLink?.platform === 'TodayTix' && !!todaytixShowtimes;

  // Schedule data source: Broadway uses bwayrush, WE/OB (and a Broadway show bwayrush lacks) uses TodayTix
  const isBwayrushSchedule = (!market || market === 'broadway') && !schedule.fromSeller;

  /** Build a deep-link URL for a specific time slot, or fall back to the generic ticket page */
  function getTicketUrl(dayIndex: number, slot: 'm' | 'e'): string | undefined {
    if (!hasTicketLink) return undefined;
    if (!isTodayTixPrimary) return primaryLink!.url;
    // The server matched the exact time. Recheck feed age after hydration on cached pages.
    if (clientNow && !isBookingFeedCurrent(importedAt, clientNow.getTime())) return primaryLink!.url;
    const dateStr = getMondayPlusDayDate(selectedMonday, dayIndex);
    const showtimeId = todaytixShowtimes!.showtimes[dateStr]?.[slot];
    if (showtimeId) {
      return `https://www.todaytix.com/booking/seating-plan?showId=${todaytixShowtimes!.todaytixId}&showtimeId=${showtimeId}`;
    }
    return primaryLink!.url;
  }

  // Button text: "Get Tickets from $X" / "£X" when price available, else "Get Tickets on {Platform}"
  const currencySymbol = getCurrencySymbol(market, venue);
  const buttonText = primaryLink?.priceFrom
    ? `Get Tickets from ${currencySymbol}${primaryLink.priceFrom}`
    : hasTicketLink
    ? `Get Tickets on ${primaryLink!.platform}`
    : '';

  return (
    <section className="card p-5 sm:p-6 pb-4 sm:pb-5 mb-4 sm:mb-6 scroll-mt-36" aria-labelledby="showtimes-heading">
      {/* Unified section-card chrome: icon + eyebrow title */}
      <header className="flex items-center justify-between gap-3 mb-4">
        <h2 id="showtimes-heading" className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 inline-flex items-center gap-2">
          <svg className="w-3.5 h-3.5 text-brand" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
          </svg>
          Showtimes
        </h2>
      </header>

      {/* Week Navigation */}
      <div className="flex items-center justify-center gap-3 mb-4">
        <button
          onClick={() => setWeekIndex(i => i - 1)}
          disabled={!canPrev}
          className="p-2.5 -m-1.5 rounded text-gray-400 hover:text-white disabled:opacity-30 disabled:cursor-default transition-colors ph-no-rageclick"
          aria-label="Previous week"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" /></svg>
        </button>
        <div className="text-center min-w-[180px]">
          <span className="text-white font-medium">{weekLabel}</span>
          {weekLabel !== `Week of ${weekRange}` && (
            <span className="text-gray-400 text-sm ml-1.5">({weekRange})</span>
          )}
        </div>
        <button
          onClick={() => setWeekIndex(i => i + 1)}
          disabled={!canNext}
          className="p-2.5 -m-1.5 rounded text-gray-400 hover:text-white disabled:opacity-30 disabled:cursor-default transition-colors ph-no-rageclick"
          aria-label="Next week"
        >
          <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" /></svg>
        </button>
      </div>

      {/* Staleness warning */}
      {staleCheck && (
        <p className="text-yellow-500/80 text-xs mb-3 text-center">Schedule may be outdated</p>
      )}

      {/* All-dark week message */}
      {isAllDark && (
        <p className="text-gray-400 text-sm text-center py-4">No performances this week</p>
      )}

      {/* Day list — right-aligned times, tight max-width for readability */}
      {!isAllDark && <div className="space-y-0 max-w-xs mx-auto">
        {week.map((day, i) => {
          const isDark = !day.m && !day.e;
          const isToday = i === todayIdx;
          return (
            <div
              key={i}
              aria-current={isToday ? 'date' : undefined}
              className={`flex items-center py-2.5 border-b border-white/5 last:border-0 ${
                isToday ? 'bg-white/[0.03] -mx-2 px-2 rounded' : ''
              }`}
            >
              <span className={`w-10 shrink-0 text-sm font-medium ${
                isToday ? 'text-brand' : isDark ? 'text-fg-muted' : 'text-gray-300'
              }`}>
                {DAY_NAMES[i]}
              </span>
              {isToday && (
                <span className="text-[10px] text-brand/70 uppercase tracking-wider mr-2">today</span>
              )}
              <span className={`ml-auto text-sm ${isDark ? 'text-fg-muted' : ''}`}>
                {isDark ? (
                  <span className="text-fg-muted">–</span>
                ) : (
                  <>
                    {day.m && (hasTicketLink ? (
                      <TicketLink
                        showName={showName ?? ''}
                        showId={showId ?? ''}
                        showSlug={showSlug}
                        platform={primaryLink!.platform}
                        url={getTicketUrl(i, 'm')!}
                        pageType="showtimes"
                        className="text-brand/90 hover:text-brand underline underline-offset-2 decoration-brand/30 hover:decoration-brand/60 transition-colors"
                      >
                        {formatTime(day.m)}
                      </TicketLink>
                    ) : <span className="text-white">{formatTime(day.m)}</span>)}
                    {day.m && day.e && <span aria-hidden="true" className="text-white/25 mx-1.5">&middot;</span>}
                    {day.e && (hasTicketLink ? (
                      <TicketLink
                        showName={showName ?? ''}
                        showId={showId ?? ''}
                        showSlug={showSlug}
                        platform={primaryLink!.platform}
                        url={getTicketUrl(i, 'e')!}
                        pageType="showtimes"
                        className="text-brand/90 hover:text-brand underline underline-offset-2 decoration-brand/30 hover:decoration-brand/60 transition-colors"
                      >
                        {formatTime(day.e)}
                      </TicketLink>
                    ) : <span className="text-white">{formatTime(day.e)}</span>)}
                  </>
                )}
              </span>
            </div>
          );
        })}
      </div>}

      {/* Footer: filled gold CTA button + schedule source attribution */}
      <div className="mt-4 text-center">
        {hasTicketLink && (
          <TicketLink
            showName={showName ?? ''}
            showId={showId ?? ''}
            showSlug={showSlug}
            platform={primaryLink!.platform}
            url={primaryLink!.url}
            pageType="showtimes"
            className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-lg bg-cta hover:bg-cta-hover text-white text-shadow-cta text-sm font-bold shadow-sm transition-colors border border-cta whitespace-nowrap mb-2"
          >
            {buttonText}
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
            </svg>
          </TicketLink>
        )}
        {isBwayrushSchedule && (
          <p className="text-fg-muted text-[11px]">
            Schedule via{' '}
            <a href="https://bwayrush.com/" target="_blank" rel="noopener noreferrer" className="hover:text-gray-400 underline underline-offset-2">
              bwayrush.com
            </a>
          </p>
        )}
      </div>
    </section>
  );
}
