// What every page's frame shows: footer review total, market-menu counts, and the
// shows whose venue changes their menu market (BRO-9809).
//
// The values are worked out at prebuild and compiled in by next.config.js
// (scripts/lib/site-shell/snapshot.js), which only does so when they match the data
// and code being built. Without them (next dev, a build with no prebuild) this
// computes the same thing live. data-core is loaded only then: it reads and indexes
// ~60 MB, which a page that needs nothing else from it should not wait for.
import type * as DataCore from './data-core';

interface SiteShellSnapshot {
  siteStats: ReturnType<typeof DataCore.getSiteStats>;
  navShowMarkets: ReturnType<typeof DataCore.getNavShowMarkets>;
  /** Keyed by UTC day: tour stops start and end. */
  marketStatsByDay: Record<string, ReturnType<typeof DataCore.getMarketStats> | undefined>;
}

const snapshot: SiteShellSnapshot | null = process.env.SITE_SHELL_SNAPSHOT
  ? JSON.parse(process.env.SITE_SHELL_SNAPSHOT)
  : null;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const live = () => require('./data-core') as typeof DataCore;

export function getSiteStats(): SiteShellSnapshot['siteStats'] {
  return snapshot?.siteStats ?? live().getSiteStats();
}

export function getMarketStats(): ReturnType<typeof DataCore.getMarketStats> {
  const today = new Date().toISOString().slice(0, 10);
  return snapshot?.marketStatsByDay[today] ?? live().getMarketStats(today);
}

export function getNavShowMarkets(): SiteShellSnapshot['navShowMarkets'] {
  return snapshot?.navShowMarkets ?? live().getNavShowMarkets();
}
