import { getBroadwayShows, getOffBroadwayShows } from '@/lib/data-core';
import { getShowSchedule, getShowShowtimeIds } from '@/lib/data-showtimes';
import { serializeShowForClient } from '@/lib/serialize-show';
import { displaysCriticScore } from '@/lib/critic-score-display';
import { buildIndex, addDays, playingOn } from '@/lib/whats-playing';
import type { BrowseShow } from '@/components/BrowseListClient';

// Server-side data for the pick-a-date page and its day landing pages (BRO-9584, BRO-9597).
export function getWhatsPlayingData() {
  const running = [...getBroadwayShows(), ...getOffBroadwayShows()]
    // An Off-Off-Broadway show is listed only once it has a critic score, like the browse pages (BRO-9209).
    // Upcoming shows count once their first preview date is known: a picked date after it lists them.
    .filter(s => (s.status === 'open' || s.status === 'previews' || (s.status === 'upcoming' && !!(s.previewsStartDate || s.openingDate))) && (!s.offOffBroadway || displaysCriticScore(s)))
    .sort((a, b) => (b.criticScore?.score ?? -1) - (a.criticScore?.score ?? -1));

  const shows: BrowseShow[] = running.map(show => {
    const { creativeTeam: _ct, tags: _tags, ageRecommendation: _age, subtitle: _sub, subtitleColor: _subc, ...slim } = serializeShowForClient(show);
    return slim;
  });

  // Starts a day before the UTC build date so a New York evening build still covers today.
  const buildDay = new Date().toISOString().slice(0, 10);
  // One index per market: a day is "posted" for Broadway whatever Off-Broadway has posted (and the reverse).
  const indexFor = (market: 'broadway' | 'off-broadway') => buildIndex(
    running
      .filter(s => (s.category ?? 'broadway') === market)
      .map(s => ({ id: s.id, status: s.status, previewsStartDate: s.previewsStartDate, openingDate: s.openingDate, closingDate: s.closingDate })),
    getShowSchedule,
    addDays(buildDay, -1),
    id => getShowShowtimeIds(id)?.showtimes,
  );
  const indexes = { broadway: indexFor('broadway'), 'off-broadway': indexFor('off-broadway') };
  const runningNow = shows.filter(s => s.status === 'open' || s.status === 'previews');
  return { shows, indexes, runningNow, buildDay };
}

/** Shows (best reviewed first) with a performance on any of these days in this market, optionally one slot only. */
export function showsPlayingOnDays(
  data: ReturnType<typeof getWhatsPlayingData>,
  days: string[],
  market: 'broadway' | 'off-broadway' = 'broadway',
  slot: 'any' | 'm' | 'e' = 'any',
): BrowseShow[] {
  const ids = new Set<string>();
  for (const d of days) for (const row of playingOn(data.indexes[market], d, slot).playing) ids.add(row.id);
  return data.shows.filter(s => ids.has(s.id) && (s.category ?? 'broadway') === market);
}
