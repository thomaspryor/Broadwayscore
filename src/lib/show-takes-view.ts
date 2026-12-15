/**
 * Show Takes display rules (BRO-9266). Pure: turns one show-takes.json entry
 * into the rows the Critic and Audience Scorecard cards render.
 *
 * Owner decisions 2026-12-13: short lists inside the existing cards; 7 lines
 * max (4 loved + 3 gripes for a good grade, the reverse for a bad one);
 * audience lines carry a word label, never a fraction or percent; critic lines
 * name the best-known outlet plus how many others ("NYT +9"), the same way on
 * every line; "Where critics split" only when the split is real (the
 * generator already enforces that).
 */

export interface TakeRow {
  mark: '+' | '−' | '±';
  phrase: string;
  /** Right-hand note: word label (audience) or outlet tag (critic). */
  note?: string;
  /** Critic rows: every outlet that made the point, for wide screens (owner, 2026-12-15). */
  noteFull?: string;
  /** Split rows: one tag per side, plus the full outlet list per side. */
  pro?: string;
  con?: string;
  proFull?: string;
  conFull?: string;
}

export interface TakeSection {
  kind: 'loved' | 'gripes' | 'split';
  label: string;
  rows: TakeRow[];
  /** Shown instead of rows when the section is empty. */
  empty?: string;
}

export interface TakeView {
  kind: 'critic' | 'audience';
  sections: TakeSection[];
}

interface RawCriticPoint { phrase: string; outlets: string[] }
interface RawAudiencePoint { phrase: string; count: number }
export interface RawShowTake {
  critic?: { loved: RawCriticPoint[]; gripes: RawCriticPoint[]; split?: { topic: string; praised: string[]; panned: string[] }[]; good: boolean; minSupport: number };
  audience?: { loved: RawAudiencePoint[]; gripes: RawAudiencePoint[]; good: boolean; minSupport: number };
}

const SHORT: Record<string, string> = {
  'The New York Times': 'NYT', 'New York Times': 'NYT', 'The Washington Post': 'Wash Post', 'New York Daily News': 'Daily News',
  'The Hollywood Reporter': 'THR', 'Entertainment Weekly': 'EW', 'The Wall Street Journal': 'WSJ', 'Wall Street Journal': 'WSJ',
  'New York Post': 'NY Post', 'The New Yorker': 'New Yorker', 'Associated Press': 'AP', 'Time Out New York': 'Time Out',
};
/** Best-known outlets first within a tier. */
const PROMINENCE = ['The New York Times', 'Vulture', 'Variety', 'The New Yorker', 'The Washington Post', 'The Wall Street Journal',
  'The Hollywood Reporter', 'Deadline', 'New York Post', 'Time Out New York', 'The Guardian', 'The Times', 'The Telegraph', 'Evening Standard'];

export function shortOutlet(name: string): string {
  return SHORT[name] || name.replace(/^The /, '');
}

/** Outlets best-known first, one per display name ("NYT" and "The New York Times" are the same outlet). */
function byProminence(outlets: string[], tierOf: (name: string) => number): string[] {
  const rank = (o: string) => { const i = PROMINENCE.indexOf(o); return i < 0 ? 99 : i; };
  const seen = new Set<string>();
  return [...outlets]
    .sort((a, b) => tierOf(a) - tierOf(b) || rank(a) - rank(b) || a.localeCompare(b))
    .map(shortOutlet)
    .filter(n => !seen.has(n) && !!seen.add(n));
}

/** The outlet to name on a line, then how many others made the same point. */
export function outletTag(outlets: string[], tierOf: (name: string) => number): string {
  const list = byProminence(outlets, tierOf);
  if (!list.length) return '';
  return list.length > 1 ? `${list[0]} +${list.length - 1}` : list[0];
}

/** Every outlet, in the same order the short tag picks its lead from (wide screens, owner 2026-12-15). */
export function outletList(outlets: string[], tierOf: (name: string) => number): string {
  return byProminence(outlets, tierOf).join(', ');
}

/** Word label relative to the most-mentioned line in the same list. */
export function mentionWord(count: number, top: number): string {
  const r = top > 0 ? count / top : 0;
  return r >= 0.6 ? 'came up a lot' : r >= 0.3 ? 'came up often' : 'some mentioned';
}

function slots(good: boolean) { return good ? { loved: 4, gripes: 3 } : { loved: 3, gripes: 4 }; }

/** Most-mentioned first, so a cap never hides a bigger point behind a smaller one (stable on ties). */
function byWeight<T>(list: T[], weight: (x: T) => number): T[] {
  return list.map((x, i) => ({ x, i })).sort((a, b) => weight(b.x) - weight(a.x) || a.i - b.i).map(o => o.x);
}

export function buildCriticView(raw: RawShowTake['critic'], tierOf: (name: string) => number): TakeView | null {
  if (!raw || !raw.loved.length) return null;
  const s = slots(raw.good);
  const split = (raw.split || []).slice(0, 2);
  // 7 lines in all: a split line takes a slot from the longer list.
  let nl = s.loved, ng = s.gripes;
  for (let i = 0; i < split.length; i++) {
    if (nl > ng) nl--;
    else if (ng > nl) ng--;
    else if (raw.good) ng--;
    else nl--;
  }
  const loved = byWeight(raw.loved, p => p.outlets.length).slice(0, nl);
  const gripes = byWeight(raw.gripes, p => p.outlets.length).slice(0, ng);
  const sections: TakeSection[] = [
    { kind: 'loved', label: 'What critics loved', rows: loved.map(p => ({ mark: '+', phrase: p.phrase, note: outletTag(p.outlets, tierOf), noteFull: outletList(p.outlets, tierOf) })) },
    { kind: 'gripes', label: 'Common gripes', rows: gripes.map(p => ({ mark: '−', phrase: p.phrase, note: outletTag(p.outlets, tierOf), noteFull: outletList(p.outlets, tierOf) })),
      empty: `No complaint came up in more than ${raw.minSupport - 1} ${raw.minSupport - 1 === 1 ? 'review' : 'reviews'}` },
  ];
  if (split.length) sections.push({ kind: 'split', label: 'Where critics split', rows: split.map(t => ({ mark: '±', phrase: t.topic, pro: outletTag(t.praised, tierOf), con: outletTag(t.panned, tierOf), proFull: outletList(t.praised, tierOf), conFull: outletList(t.panned, tierOf) })) });
  return { kind: 'critic', sections };
}

export function buildAudienceView(raw: RawShowTake['audience']): TakeView | null {
  if (!raw || !raw.loved.length) return null;
  const s = slots(raw.good);
  const loved = byWeight(raw.loved, p => p.count).slice(0, s.loved);
  const gripes = byWeight(raw.gripes, p => p.count).slice(0, s.gripes);
  const top = Math.max(1, ...[...loved, ...gripes].map(p => p.count));
  const sections: TakeSection[] = [
    { kind: 'loved', label: 'What audiences loved', rows: loved.map(p => ({ mark: '+', phrase: p.phrase, note: mentionWord(p.count, top) })) },
  ];
  if (gripes.length) sections.push({ kind: 'gripes', label: 'Common gripes', rows: gripes.map(p => ({ mark: '−', phrase: p.phrase, note: mentionWord(p.count, top) })) });
  return { kind: 'audience', sections };
}
