/**
 * Diary catalog merge + Add-show result ranking. Split out of show-import.ts
 * (BRO-7486): the site-wide search hook imports these two functions, and
 * pulling the whole import module (Show Score / Mezzanine / Theatr adapters)
 * into every page's first-load JS cost /show/[slug] about 7kB gzip.
 * show-import.ts re-exports them for the import flow.
 */
import { isSameRun } from '@/lib/run-choice';
import { withoutTourTown } from './diary-tour';
import { productionTitleKey } from '../../scripts/lib/production-title-key';

// ---------------------------------------------------------------------------
// Diary catalog merge (shared by ImportShows matching + the My Shows Add-show
// search dropdown — one merge implementation, two consumers).
// ---------------------------------------------------------------------------

/** Shape of an entry in public/data/diary-search.json (see generate-diary-data.js). */
export interface DiarySearchEntry {
  id: string;
  title: string;
  slug: string;
  status: string;
  dy?: boolean;
  venue?: string;
  city?: string;
  od?: string;
  /** Closing date: only on rows that come from shows.json (catalogue-search-gap.js). */
  cd?: string;
  category?: string;
  /** Multi-production groups (same title, distinct venues) — expanded into
   *  individual entries below rather than kept as one ambiguous row. */
  prods?: { id: string; v?: string; ci?: string; co?: string; cat?: string }[];
}

interface MergeableShow {
  id: string;
  title: string;
  venue?: string;
  od?: string;
  cd?: string;
}

/**
 * Merge the diary-only catalog (regional/international/historical shows,
 * Mezzanine-sourced) into a base scored-shows catalog for search/import
 * matching. Expands multi-production groups into venue-distinct entries and
 * skips diary rows whose title+venue is already covered by the base catalog
 * (never shadow a scored show with an unscored diary duplicate).
 */
export function mergeDiaryShows<T extends MergeableShow>(baseShows: T[], diaryShows: DiarySearchEntry[]): T[] {
  const merged = [...baseShows];
  // Dedup key is frozen from the BASE (scored) catalog only — never shadow a
  // scored show with an unscored diary duplicate. Growing this map as diary
  // rows are accepted made later diary rows collide against EARLIER diary
  // rows instead of the base catalog, silently dropping ~35% of the diary
  // catalog from search (ship-check finding, 2026-07-14). Each diary entry
  // already has a unique Mezzanine id, so diary-vs-diary "duplicates" are
  // left in — collapsing them isn't this function's job.
  const byTitle = new Map<string, T[]>();
  for (const s of baseShows) {
    const key = productionTitleKey(s.title);
    const bucket = byTitle.get(key);
    if (bucket) bucket.push(s);
    else byTitle.set(key, [s]);
  }
  // BRO-9879: compare the building, not the spelling ("The Bridge Theatre"), and
  // keep a different run at the same theater (Heathers at The Other Palace, 2018 and 2021).
  const covered = (sameTitle: T[] | undefined, venue: string, od?: string) =>
    !!sameTitle?.some(b => isSameRun({ venue: b.venue, openingDate: b.od, closingDate: b.cd }, { venue, openingDate: od }));
  for (const s of diaryShows) {
    const sameTitle = byTitle.get(productionTitleKey(s.title));
    if (s.prods) {
      for (const p of s.prods) {
        const venue = p.v || '';
        if (venue && !covered(sameTitle, venue)) {
          merged.push(withoutTourTown({ id: p.id, title: s.title, slug: p.id, status: s.status || 'closed', venue, category: p.cat, city: p.ci, dy: true }) as unknown as T);
        }
      }
      continue;
    }
    // Skip if no venue to differentiate, and title already exists in the base catalog
    if (!s.venue && sameTitle) continue;
    // Skip if same venue already covered by a scored base-catalog show
    if (s.venue && covered(sameTitle, s.venue, s.od)) continue;
    merged.push(withoutTourTown(s) as unknown as T);
  }
  return merged;
}

// NYC (off-broadway) and London (west-end) diary shows surface before the
// deep tail (us-regional/uk-regional/international/other) — owner direction
// 2026-07-14: "typing 'Cats' should never bury the Broadway revival under 40
// regional Cats productions."
const NEAR_MARKET_CATEGORIES = new Set(['off-broadway', 'west-end']);

interface RankableDiaryResult {
  dy?: boolean;
  category?: string;
  rc?: number;
  od?: string;
}

/**
 * Re-order Fuse search results for the My Shows Add-show dropdown: scored
 * (non-diary) matches always first, regardless of fuzzy-match score; diary-
 * only matches follow, tie-broken by market (NYC/London first) → popularity
 * (audienceRatingsCount desc) → recency (openingDate desc). Header/site
 * search never calls this — only the diary-merged Add-show index does.
 */
export function tierSearchResults<T>(results: T[], limit: number): T[] {
  const scored: T[] = [];
  const diaryOnly: T[] = [];
  for (const r of results) ((r as RankableDiaryResult).dy ? diaryOnly : scored).push(r);
  diaryOnly.sort((a, b) => {
    const ra = a as RankableDiaryResult;
    const rb = b as RankableDiaryResult;
    const marketDiff = Number(!NEAR_MARKET_CATEGORIES.has(ra.category || '')) - Number(!NEAR_MARKET_CATEGORIES.has(rb.category || ''));
    if (marketDiff !== 0) return marketDiff;
    const popDiff = (rb.rc || 0) - (ra.rc || 0);
    if (popDiff !== 0) return popDiff;
    return (rb.od || '').localeCompare(ra.od || '');
  });
  return [...scored, ...diaryOnly].slice(0, limit);
}
