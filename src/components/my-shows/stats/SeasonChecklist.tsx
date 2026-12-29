'use client';
/**
 * This season's Broadway openings as a checklist (BRO-10232): the same shelf
 * as the Tony winner lists. Seen shows lead, so a short list never opens on a
 * row of dimmed posters.
 */
import ScrollRow from '@/components/ScrollRow';
import { Poster, formatPillDate } from '@/components/user/upcoming-cards';
import type { SeasonOpening, SeasonOpenings } from '@/lib/stats';
import { ChipButton, GoldTrack, ModuleHeader, StatsCard, pressableClass } from './primitives';

export default function SeasonChecklist({
  season,
  onOpenList,
  onOpenEntry,
}: {
  season: SeasonOpenings;
  onOpenList: (which: 'seen' | 'unseen') => void;
  onOpenEntry: (e: SeasonOpening) => void;
}) {
  if (season.total === 0) return null;
  return (
    <StatsCard>
      <ModuleHeader
        title="Broadway this season"
        caption={`${season.label} openings`}
        right={
          <button
            type="button"
            data-testid="stats-season"
            onClick={() => onOpenList('seen')}
            aria-label={`${season.seen} of ${season.total} openings seen. Opens the list.`}
            className={`${pressableClass} rounded text-sm font-bold text-gray-300 tabular-nums whitespace-nowrap`}
          >
            {season.seen} <span className="text-fg-muted font-semibold">of {season.total} seen</span>
          </button>
        }
      />
      <GoldTrack pct={season.completion} />
      <ScrollRow className="flex gap-2.5 overflow-x-auto py-3 -mx-4 px-4 sm:-mx-5 sm:px-5 scrollbar-hide">
        {season.entries.map((e) => (
          <button
            key={e.id}
            type="button"
            data-testid={e.seen ? 'stats-season-poster-seen' : 'stats-season-poster-unseen'}
            onClick={() => onOpenEntry(e)}
            aria-label={`${e.title}, opened ${formatPillDate(e.openingDate)}. ${e.seen ? 'Seen' : 'Not seen'}.`}
            className={`${pressableClass} group flex-shrink-0 w-[84px] rounded-lg`}
          >
            <span
              className={`relative block w-full aspect-[2/3] rounded-lg overflow-hidden bg-surface-overlay border ${
                e.seen ? 'border-brand/50' : 'border-white/5 opacity-50 grayscale group-hover:opacity-75'
              } transition-opacity`}
            >
              <Poster url={e.posterUrl} title={e.title} />
            </span>
            <span className={`block text-xs tabular-nums mt-1 text-center ${e.seen ? 'text-gray-300 font-semibold' : 'text-fg-muted'}`}>
              {formatPillDate(e.openingDate)}
            </span>
          </button>
        ))}
      </ScrollRow>
      {season.unseen.length > 0 && (
        <ChipButton testId="stats-season-unseen" onClick={() => onOpenList('unseen')}>
          {season.unseen.length} unseen
        </ChipButton>
      )}
    </StatsCard>
  );
}
