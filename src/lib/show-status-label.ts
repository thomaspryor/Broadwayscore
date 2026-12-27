// BRO-9787: one place that turns a show's status into words.
//
// Several components wrote their own open/previews/... ternary ending in a
// bare "Closed" fallback, so any status they forgot ('announced', 'upcoming', 'previews')
// silently read "Closed": an announced Broadway revival's Quick Facts said
// "Status: Closed" on the live site (found by the /dev/show-states test page).
// tests/unit/show-status-label.test.mjs fails if a new chain like that appears.

const TITLE: Record<string, string> = {
  open: 'Now Playing',
  previews: 'In Previews',
  upcoming: 'Upcoming',
  announced: 'Announced',
  closed: 'Closed',
};

const SENTENCE: Record<string, string> = {
  open: 'Now playing',
  previews: 'In previews',
  upcoming: 'Upcoming',
  announced: 'Announced',
  closed: 'Closed',
};

/** "Now Playing", "In Previews", "Upcoming", "Announced", "Closed"; '' for an unknown status (never a guess). */
export function showStatusLabel(status: string | null | undefined, style: 'title' | 'sentence' = 'title'): string {
  if (!status) return '';
  return (style === 'sentence' ? SENTENCE : TITLE)[status] ?? '';
}

/** True while a show is performing (previews count): box office "Running". */
export function isShowRunning(status: string | null | undefined): boolean {
  return status === 'open' || status === 'previews';
}
