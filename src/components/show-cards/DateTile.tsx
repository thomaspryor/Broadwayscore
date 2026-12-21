import { dateTileParts } from '@/lib/upcoming-date-tile';
import { AudienceChip } from './ShowPills';

/**
 * Calendar tile for the score column of an upcoming show's card (BRO-9611):
 * the month, a big day number and the weekday, where a scored show has its
 * badge. Same footprint as the compact ScoreBadge (md) and the same column
 * width, so a list of upcoming cards lines up with every other list. The
 * whole date is read out once (sr-only); the visible pieces are hidden from
 * screen readers. An early audience grade, where one exists, stays under it.
 */
export function DateTile({ show, today }: {
  show: { openingDate?: string | null; previewsStartDate?: string | null; audienceGrade?: { grade: string; color: string; tooltip: string } | null };
  today?: string;
}) {
  const d = dateTileParts(show, today);
  return (
    <div className="flex-shrink-0 flex flex-col items-center gap-1.5 w-20 sm:w-24" data-testid="date-tile">
      <span className="sr-only">{d.spoken}</span>
      {/* Weekday (or the year, far out) rides on the label line so the column is no taller than the poster (BRO-9611). */}
      <span className="text-xs font-semibold whitespace-nowrap text-fg-muted" aria-hidden="true">{d.foot ? `${d.label} ${d.foot}` : d.label}</span>
      <div
        className="w-16 h-16 lg:w-[72px] lg:h-[72px] rounded-xl bg-surface-overlay border border-white/10 flex flex-col items-center justify-center leading-none"
        aria-hidden="true"
      >
        {d.day ? (
          <>
            <span className="text-xs font-semibold uppercase tracking-wider text-brand">{d.month}</span>
            <span className="mt-0.5 text-3xl font-bold text-white">{d.day}</span>
          </>
        ) : (
          <span className="text-sm font-bold text-fg-muted">TBA</span>
        )}
      </div>
      {/* A few shows in previews already have an early audience grade: keep it. */}
      {show.audienceGrade && <AudienceChip grade={show.audienceGrade} />}
    </div>
  );
}
