/**
 * The show title inside a poster button's aria-label ("Oh, Mary!, critic score 88, tap to save to To See").
 * Titles can hold commas, so the text before the first comma is not the title: match the known ones.
 * Throws when none fits, so a test can never compare against an empty or half title (BRO-9872).
 */
export function titleFromLabel(label: string, titles: Iterable<string>): string {
  let best = '';
  for (const t of titles) {
    if (t.length > best.length && (label === t || label.startsWith(`${t}, `))) best = t;
  }
  if (!best) throw new Error(`no known show title in the button label "${label}"`);
  return best;
}
