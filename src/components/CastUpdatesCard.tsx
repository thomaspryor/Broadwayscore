'use client';

import { useState } from 'react';
import type { ShowCastChanges, CastEvent, CastHistoryEntry } from '@/lib/data-types';

interface CastUpdatesCardProps {
  castChanges: ShowCastChanges;
  showStatus: string;
}

const INITIAL_COUNT = 3;
const INITIAL_HISTORY_COUNT = 3;

function PersonIcon() {
  return (
    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
    </svg>
  );
}

function ArrowRightIcon() {
  return (
    <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M14 5l7 7m0 0l-7 7m7-7H3" />
    </svg>
  );
}

function ArrowLeftIcon() {
  return (
    <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 19l-7-7m0 0l7-7m-7 7h18" />
    </svg>
  );
}

function CalendarIcon() {
  return (
    <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
    </svg>
  );
}

function ExternalLinkIcon() {
  return (
    <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg className={className || "w-4 h-4"} fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
    </svg>
  );
}

// Use UTC-based formatting to avoid timezone-related hydration mismatch
function formatEventDate(dateStr: string): string {
  const date = new Date(dateStr);
  if (isNaN(date.getTime())) return dateStr;

  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()}`;
}

function formatDateRanges(dates: string[]): string {
  if (dates.length === 0) return '';
  if (dates.length === 1) return formatEventDate(dates[0]);
  const sorted = [...dates].sort();
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const groups: string[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    const prev = new Date(sorted[i - 1]);
    const curr = new Date(sorted[i]);
    if ((curr.getTime() - prev.getTime()) / (1000 * 60 * 60 * 24) <= 1.5) {
      groups[groups.length - 1].push(sorted[i]);
    } else {
      groups.push([sorted[i]]);
    }
  }
  return groups.map(group => {
    if (group.length === 1) return formatEventDate(group[0]);
    const s = new Date(group[0]), e = new Date(group[group.length - 1]);
    if (s.getUTCFullYear() === e.getUTCFullYear() && s.getUTCMonth() === e.getUTCMonth()) {
      return `${months[s.getUTCMonth()]} ${s.getUTCDate()}\u2013${e.getUTCDate()}, ${s.getUTCFullYear()}`;
    }
    return `${formatEventDate(group[0])} \u2013 ${formatEventDate(group[group.length - 1])}`;
  }).join(', ');
}

function getEventConfig(event: CastEvent): {
  colorClass: string;
  bgClass: string;
  borderClass: string;
  icon: React.ReactNode;
  label: string;
} {
  switch (event.type) {
    case 'departure':
      return {
        colorClass: 'text-rose-400',
        bgClass: 'bg-rose-500/15',
        borderClass: 'border-rose-500/20',
        icon: <ArrowLeftIcon />,
        label: 'Departing',
      };
    case 'arrival':
      return {
        colorClass: 'text-emerald-400',
        bgClass: 'bg-emerald-500/15',
        borderClass: 'border-emerald-500/20',
        icon: <ArrowRightIcon />,
        label: event.endDate ? 'Joining (Limited)' : 'Joining',
      };
    case 'absence':
      return {
        colorClass: 'text-amber-400',
        bgClass: 'bg-amber-500/15',
        borderClass: 'border-amber-500/20',
        icon: <CalendarIcon />,
        label: 'Out',
      };
    case 'note':
      return {
        colorClass: 'text-blue-400',
        bgClass: 'bg-blue-500/15',
        borderClass: 'border-blue-500/20',
        icon: <CalendarIcon />,
        label: 'Update',
      };
    case 'closure':
      return {
        colorClass: 'text-rose-400',
        bgClass: 'bg-rose-500/15',
        borderClass: 'border-rose-500/20',
        icon: <CalendarIcon />,
        label: 'Show closes',
      };
  }
}

function CastEventRow({ event }: { event: CastEvent }) {
  const config = getEventConfig(event);

  return (
    <div className={`${config.bgClass} border ${config.borderClass} rounded-lg p-3 sm:p-4`}>
      <div className="flex items-start gap-3">
        {/* Type indicator */}
        <div className={`flex-shrink-0 mt-0.5 ${config.colorClass}`}>
          {config.icon}
        </div>

        {/* Content */}
        <div className="flex-1 min-w-0">
          {/* Name & role */}
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            {event.name ? (
              <span className="text-white font-semibold text-sm">{event.name}</span>
            ) : null}
            <span className={`text-xs font-medium ${config.colorClass}`}>{config.label}</span>
            {event.role && event.role !== 'Unknown' && (
              <span className="text-fg-muted text-xs">as {event.role}</span>
            )}
          </div>

          {/* Date info */}
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
            {event.date && (
              <span>
                {formatEventDate(event.date)}
                {event.endDate && ` \u2013 ${formatEventDate(event.endDate)}`}
              </span>
            )}
            {event.dates && event.dates.length > 0 && (
              <span>{formatDateRanges(event.dates)}</span>
            )}
          </div>

          {/* Note */}
          {event.note && (
            <p className="mt-1 text-xs text-gray-400 leading-relaxed">{event.note}</p>
          )}

          {/* Source link */}
          {event.sourceUrl && (
            <a
              href={event.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className={`tap-compact inline-flex items-center gap-1 mt-1.5 px-1 -ml-1 text-xs ${config.colorClass} hover:brightness-125 transition-all`}
            >
              Source
              <ExternalLinkIcon />
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

function ClockIcon() {
  return (
    <svg className="w-3 h-3 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
    </svg>
  );
}

function HistoryEntryRow({ entry }: { entry: CastHistoryEntry }) {
  return (
    <div className="bg-surface-overlay border border-white/5 rounded-lg p-3 sm:p-4">
      <div className="flex items-start gap-3">
        <div className="flex-shrink-0 mt-0.5 text-fg-muted">
          <ClockIcon />
        </div>
        <div className="flex-1 min-w-0">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            {entry.name ? (
              <span className="text-white font-semibold text-sm">{entry.name}</span>
            ) : null}
            {entry.role && entry.role !== 'Unknown' && (
              <span className="text-fg-muted text-xs">as {entry.role}</span>
            )}
          </div>

          {(entry.since || entry.until) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
              <span>
                {entry.since && entry.until
                  ? `${formatEventDate(entry.since)} – ${formatEventDate(entry.until)}`
                  : entry.until
                  ? `Through ${formatEventDate(entry.until)}`
                  : `Since ${formatEventDate(entry.since as string)}`}
              </span>
            </div>
          )}

          {entry.note && (
            <p className="mt-1 text-xs text-gray-400 leading-relaxed">{entry.note}</p>
          )}

          {entry.sourceUrl && (
            <a
              href={entry.sourceUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="tap-compact inline-flex items-center gap-1 mt-1.5 px-1 -ml-1 text-xs text-gray-400 hover:text-white hover:brightness-125 transition-all"
            >
              Source
              <ExternalLinkIcon />
            </a>
          )}
        </div>
      </div>
    </div>
  );
}

function sortEvents(events: CastEvent[]): CastEvent[] {
  const typeOrder: Record<string, number> = { closure: -1, departure: 0, arrival: 1, absence: 2, note: 3 };
  return [...events].sort((a, b) => {
    const typeA = typeOrder[a.type] ?? 4;
    const typeB = typeOrder[b.type] ?? 4;
    if (typeA !== typeB) return typeA - typeB;
    if (a.date && b.date) return a.date.localeCompare(b.date);
    if (a.date) return -1;
    if (b.date) return 1;
    return 0;
  });
}

export default function CastUpdatesCard({ castChanges, showStatus }: CastUpdatesCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);

  // Upcoming events don't make sense once a show has closed; history still does.
  const upcoming = showStatus === 'closed' ? [] : (castChanges.upcoming || []);
  const history = castChanges.history || [];

  // Don't render if there's nothing upcoming and no past-cast history
  if (upcoming.length === 0 && history.length === 0) return null;

  const sorted = sortEvents(upcoming);
  const hasMore = sorted.length > INITIAL_COUNT;
  const displayed = expanded ? sorted : sorted.slice(0, INITIAL_COUNT);
  const hiddenCount = sorted.length - INITIAL_COUNT;

  const hasMoreHistory = history.length > INITIAL_HISTORY_COUNT;
  const displayedHistory = historyExpanded ? history : history.slice(0, INITIAL_HISTORY_COUNT);
  const hiddenHistoryCount = history.length - INITIAL_HISTORY_COUNT;

  return (
    <section className="card p-5 sm:p-6 pb-4 sm:pb-5 mb-4 sm:mb-6" aria-labelledby="cast-updates-heading">
      {/* Unified section-card chrome: icon + eyebrow title */}
      <header className="flex items-center justify-between gap-3 mb-4">
        <h2 id="cast-updates-heading" className="text-[11px] font-bold uppercase tracking-[0.12em] text-gray-400 leading-none m-0 inline-flex items-center gap-2">
          <span className="text-brand inline-flex"><PersonIcon /></span>
          Cast Updates
        </h2>
      </header>

      {sorted.length > 0 && (
        <div className="space-y-3">
          {displayed.map((event, i) => (
            <CastEventRow key={`${event.type}-${event.name}-${event.date || i}`} event={event} />
          ))}
        </div>
      )}

      {hasMore && (
        <button
          onClick={() => setExpanded(!expanded)}
          className="mt-3 w-full flex items-center justify-center gap-1.5 py-2 text-sm font-medium text-gray-400 hover:text-white bg-surface-overlay hover:bg-white/10 rounded-lg transition-colors border border-white/5"
        >
          {expanded ? 'Show less' : `Show ${hiddenCount} more update${hiddenCount === 1 ? '' : 's'}`}
          <ChevronDownIcon className={`w-4 h-4 transition-transform ${expanded ? 'rotate-180' : ''}`} />
        </button>
      )}

      {history.length > 0 && (
        <div className={sorted.length > 0 ? 'mt-5 pt-4 border-t border-white/5' : ''}>
          <h3 className="text-[11px] font-bold uppercase tracking-[0.12em] text-fg-muted leading-none m-0 mb-3">
            Previously in This Show
          </h3>
          <div className="space-y-3">
            {displayedHistory.map((entry, i) => (
              <HistoryEntryRow key={`${entry.name}-${entry.since || i}`} entry={entry} />
            ))}
          </div>
          {hasMoreHistory && (
            <button
              onClick={() => setHistoryExpanded(!historyExpanded)}
              className="mt-3 w-full flex items-center justify-center gap-1.5 py-2 text-sm font-medium text-gray-400 hover:text-white bg-surface-overlay hover:bg-white/10 rounded-lg transition-colors border border-white/5"
            >
              {historyExpanded ? 'Show less' : `Show ${hiddenHistoryCount} more past cast member${hiddenHistoryCount === 1 ? '' : 's'}`}
              <ChevronDownIcon className={`w-4 h-4 transition-transform ${historyExpanded ? 'rotate-180' : ''}`} />
            </button>
          )}
        </div>
      )}
    </section>
  );
}
