/**
 * The app's Profitability screen feed (BRO-9116 Round 2): public/data/biz/index.json.
 *
 * Mirrors the /biz dashboard's show lists as collection rows, so the app draws
 * them with the list screen it already has. Every money phrase is written here
 * with the web's own formatters, never in the app, so both say the same thing.
 * The builder takes its data and its row maker as inputs: the test reads no
 * live data (live-data-lane).
 */
import { formatCapitalization } from './biz-format';
import { getModelRecoupmentLabels } from './commercial-display';
import { splitStruggling } from './closing-watch';
import type { CollectionRow, RowShow } from './mobile-collections';
import type { SeasonMoneyPanel } from './biz-season-money-types';
import type {
  ApproachingRecoupmentShow,
  AtRiskShow,
  ClosingWatchShow,
  CommercialShowRow,
  RecentRecoupmentShow,
} from './data-types';

export const BIZ_MOBILE_VERSION = 1;

export type BizSectionId = 'recouped' | 'approaching' | 'closing-watch' | 'closing-before-recouping' | 'at-risk' | 'all-open';

export interface BizSection {
  id: BizSectionId;
  title: string;
  /** One line under the title saying what the list is. */
  sub: string;
  rows: CollectionRow[];
}

export interface BizMobile {
  v: number;
  generatedAt: string;
  /** Web path the app opens for anything this feed leaves out. */
  path: '/biz';
  headline: { productions: number; recouped: number; disclosedCapitalization: number; disclosedCount: number };
  /** Data dates, as the web page prints them ("Grosses through Dec 7, 2026"). */
  freshness: string | null;
  seasonPanel: SeasonMoneyPanel;
  sections: BizSection[];
}

export type BizRowOf = (show: RowShow, note: string | null, index: number) => CollectionRow;

/** "$1.2M" / "$850K" for a weekly gross. */
export function weeklyMoney(n: number): string {
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1).replace(/\.0$/, '')}M`;
  return `$${Math.round(n / 1000)}K`;
}

const cap = (s: { capitalization: number | null; capitalizationIsEstimate: boolean; capitalizationIsMaximum?: boolean }) =>
  s.capitalization == null ? null : `${formatCapitalization(s.capitalization, s.capitalizationIsEstimate, Boolean(s.capitalizationIsMaximum))} capitalization`;

const join = (...parts: Array<string | null | undefined | false>) => parts.filter(Boolean).join(' · ') || null;

export function recoupedNote(s: RecentRecoupmentShow): string | null {
  let when: string;
  if (s.reportedAfterClosing) when = 'Recouped after closing';
  else if (s.weeksToRecoup == null) when = 'Recouped';
  else when = `Recouped in ${s.weeksIsEstimate ? '~' : ''}${s.weeksToRecoup} weeks`;
  return join(when, cap(s));
}

const TREND: Record<string, string | null> = { improving: 'grosses up', steady: 'grosses steady', declining: 'grosses down', unknown: null };

export function approachingNote(s: ApproachingRecoupmentShow): string | null {
  const labels = getModelRecoupmentLabels(s.modelRecoupmentPct);
  return join(`~${labels.valueText} recouped (est.)`, TREND[s.trend] ?? null);
}

export function belowBreakEvenNote(s: { avgWeeklyGross: number; breakEven: number }): string {
  return `Grossing ${weeklyMoney(s.avgWeeklyGross)}/wk vs ~${weeklyMoney(s.breakEven)} break-even`;
}

export function closingWatchNote(s: ClosingWatchShow): string | null {
  const weeks = s.weeksBelowBreakEven > 0 ? `${s.weeksBelowBreakEven} wk${s.weeksBelowBreakEven === 1 ? '' : 's'} under break-even` : null;
  return join(belowBreakEvenNote(s), weeks);
}

export function openShowNote(s: CommercialShowRow): string | null {
  return join(s.designation, cap(s));
}

interface BuildArgs {
  generatedAt: string;
  headline: BizMobile['headline'];
  freshness: string | null;
  seasonPanel: SeasonMoneyPanel;
  recouped: RecentRecoupmentShow[];
  approaching: ApproachingRecoupmentShow[];
  closingWatch: ClosingWatchShow[];
  atRisk: AtRiskShow[];
  allOpen: CommercialShowRow[];
  /** shows.json entry for a commercial slug, or null when it has none (dropped). */
  showOf: (slug: string) => RowShow | null;
  rowOf: BizRowOf;
}

export function buildBizMobile(a: BuildArgs): BizMobile {
  let index = 0; // one image budget across the whole file, top rows first
  const rows = <T extends { slug: string }>(list: T[], note: (s: T) => string | null): CollectionRow[] => {
    const out: CollectionRow[] = [];
    const seen = new Set<string>();
    for (const s of list) {
      const show = a.showOf(s.slug);
      if (!show || seen.has(show.id)) continue;
      seen.add(show.id);
      out.push(a.rowOf(show, note(s), index++));
    }
    return out;
  };
  const watched = new Set(a.closingWatch.map((s) => s.slug));
  // The page's own split (assignBizSections), so a show with an announced closing never reads "At Risk" here.
  const struggling = splitStruggling(a.atRisk.filter((s) => !watched.has(s.slug)));
  // Titles are the headings on /biz (tests/unit/mobile-biz.test.ts compares them with the page).
  const sections: BizSection[] = [
    { id: 'recouped' as const, title: 'Recent Recoupments', sub: 'Paid back their investors in the last two years', rows: rows(a.recouped, recoupedNote) },
    { id: 'approaching' as const, title: 'Approaching Recoupment', sub: 'Our model says these are at least halfway there', rows: rows(a.approaching, approachingNote) },
    { id: 'closing-watch' as const, title: 'Closing Watch', sub: 'Grossing under break-even for weeks in a row', rows: rows(a.closingWatch, closingWatchNote) },
    { id: 'closing-before-recouping' as const, title: 'Closing Before Recouping', sub: 'Closing date announced, investors not paid back', rows: rows(struggling.closing, belowBreakEvenNote) },
    { id: 'at-risk' as const, title: 'At Risk', sub: 'Unlikely to recoup at current grosses', rows: rows(struggling.atRisk, belowBreakEvenNote) },
    {
      id: 'all-open' as const,
      title: 'All Currently Running Shows',
      sub: 'Where each one stands',
      rows: rows([...a.allOpen].sort((x, y) => x.title.localeCompare(y.title)), openShowNote),
    },
  ].filter((s) => s.rows.length > 0);
  return { v: BIZ_MOBILE_VERSION, generatedAt: a.generatedAt, path: '/biz', headline: a.headline, freshness: a.freshness, seasonPanel: a.seasonPanel, sections };
}
