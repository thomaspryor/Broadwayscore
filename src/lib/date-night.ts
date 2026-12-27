// One rule for "Perfect for Date Night" (homepage shelf, browse page, guide).
//
// BRO-9562: the shelf read only hand-set `romantic`/`drama` tags. Nobody sets
// those on new shows, so as older tagged shows closed the shelf shrank to 3 and
// the homepage hid it. Every live show already gets genres automatically from
// scripts/tag-genres.js (LLM pass in rebuild-fast) into src/config/genre-tags.json,
// so the rule reads those too and stays full without anyone touching tags.
//
// Mirror: BroadwayScorecard-app lib/home-shelves.ts isDateNightShow.
import genreTags from '@/config/genre-tags.json';

const GENRES = genreTags as Record<string, string[] | undefined>;

/** Hand tags that make a show a date-night pick. */
const DATE_NIGHT_TAGS = ['romantic', 'drama', 'date-night', 'sophisticated'];
// Automatic genres that count: romance, and comedy unless also family. 'drama'
// is left out on purpose: the tagger uses it for almost every play, including
// grim ones.
// 'all ages' matches the kids shelf, so a show never sits on both.
const KID_AGES = ['ages 3', 'ages 4', 'ages 5', 'ages 6', 'ages 7', 'ages 8', 'all ages'];

export function showGenres(showId: string): string[] {
  return GENRES[showId] ?? [];
}

export function isDateNightShow(show: {
  id: string;
  status?: string;
  tags?: string[];
  ageRecommendation?: string;
}): boolean {
  if (show.status !== 'open') return false;
  const tags = (show.tags ?? []).map(t => t.toLowerCase());
  const genres = showGenres(show.id);
  const age = show.ageRecommendation?.toLowerCase() ?? '';
  if (KID_AGES.some(a => age.includes(a))) return false;
  if (tags.includes('family')) return false;
  if (DATE_NIGHT_TAGS.some(t => tags.includes(t))) return true;
  if (genres.includes('romance')) return true;
  // A comedy the tagger also calls family (Disney, kids' stories) is not a date pick.
  return genres.includes('comedy') && !genres.includes('family');
}
