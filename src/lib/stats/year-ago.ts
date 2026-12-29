/**
 * The diary's "a year ago today" line (BRO-10232): entries seen on this day in
 * the most recent earlier year that has one. Dates are compared as text.
 */
export interface YearAgoRow {
  show_id: string;
  rating: number;
  date_seen: string | null;
}

export interface YearAgo<T extends YearAgoRow> {
  years: number;
  entries: T[];
}

const isLeap = (y: number) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;

export function pickYearAgo<T extends YearAgoRow>(rows: readonly T[], today: string): YearAgo<T> | null {
  const year = parseInt(today.slice(0, 4), 10);
  const days = [today.slice(5, 10)];
  // Feb 29 has no day of its own in an ordinary year: show it on the 28th.
  if (days[0] === '02-28' && !isLeap(year)) days.push('02-29');
  let best: YearAgo<T> | null = null;
  for (const r of rows) {
    const d = r.date_seen?.slice(0, 10);
    if (!d || !days.includes(d.slice(5))) continue;
    const years = year - parseInt(d.slice(0, 4), 10);
    if (years < 1) continue;
    if (!best || years < best.years) best = { years, entries: [r] };
    else if (years === best.years && !best.entries.some((e) => e.show_id === r.show_id)) best.entries.push(r);
  }
  return best;
}

const WORDS = ['', 'A', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

export function yearAgoLead(years: number): string {
  return `${WORDS[years] ?? years} ${years === 1 ? 'year' : 'years'} ago today`;
}
