// BRO-9568: types and helpers for the money email's season panel, kept apart from the builder
// (biz-season-money.ts reads the data files) so any component can import them.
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
  overlapNote: string | null;
  rowsHead: string;
  rows: { key: string; label: string; amount: string; delta: number; pct: string | null; note: MoneyRun[] }[];
  total: string;
  first: string;
  last: string;
  weeks: number;
}
export interface SeasonMoneyPanel { season: string; scoreboard: SeasonScoreboard | null; box: SeasonBoxOffice | null }

/** The site path of a show link from the email builder (absolute URLs to our own pages). */
export function sitePath(url: string): string {
  return url.replace(/^https:\/\/broadwayscorecard\.com/, '') || '/';
}
