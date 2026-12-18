// BRO-9568: the money email's season table and season box office, for /biz and /biz/season-box-office.
// Built by the email's own builder (scripts/money-monthly/season-panel.js), so the page and the email
// never disagree. Build-time only (static export): it reads the data files and runs once per build.
import { buildSeasonPanel } from '../../scripts/money-monthly/season-panel';
import { buildMobileProfitability } from '../../scripts/lib/mobile-show-commercial';
import * as seasonProfile from './season-profile';
import { getMarketDate } from './date-utils';
import commercialData from '../../data/commercial.json';
import showsData from '../../data/shows.json';
import grossesData from '../../data/grosses.json';
import grossesHistoryData from '../../data/grosses-history.json';

/** Text with emphasis or links: plain, bold, or a show link. */
export type MoneyRun = string | { b: string } | { a: { title: string; url: string } };
export interface MoneyTile { value: string; label: string; sub: string | null }
export interface SeasonScoreboard {
  season: string;
  columns: { key: string; lines: string[]; muted?: boolean }[];
  rows: { label: string; values: (string | null)[] }[];
  capital: { label: string; values: (string | null)[] }[];
  projection: MoneyTile[] | null;
}
export interface SeasonBoxOffice {
  isSeason: boolean;
  heading: string;
  tiles: MoneyTile[];
  whyHead: string;
  context: string;
  findings: { lead: string; body: string }[];
  rowsHead: string;
  rows: { key: string; label: string; amount: string; delta: number; pct: string | null; note: MoneyRun[] }[];
  total: string;
  first: string;
  last: string;
  weeks: number;
}
export interface SeasonMoneyPanel { season: string; scoreboard: SeasonScoreboard | null; box: SeasonBoxOffice | null }

let cached: SeasonMoneyPanel | null = null;

export function getSeasonMoneyPanel(): SeasonMoneyPanel {
  if (cached) return cached;
  const profitOf = (show: unknown) => {
    try { return buildMobileProfitability(show as Parameters<typeof buildMobileProfitability>[0]); } catch { return null; }
  };
  cached = buildSeasonPanel({
    commercial: (commercialData as { shows: object }).shows,
    shows: (showsData as unknown as { shows: object[] }).shows,
    grosses: grossesData,
    grossesHistory: grossesHistoryData,
    today: getMarketDate('broadway'),
    profitOf,
    seasonProfile,
  }) as SeasonMoneyPanel;
  return cached;
}

/** The site path of a show link from the email builder (absolute URLs to our own pages). */
export function sitePath(url: string): string {
  return url.replace(/^https:\/\/broadwayscorecard\.com/, '') || '/';
}
