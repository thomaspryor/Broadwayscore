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

import type { SeasonMoneyPanel } from './biz-season-money-types';
export type { MoneyRun, MoneyTile, SeasonScoreboard, SeasonBoxOffice, SeasonMoneyPanel } from './biz-season-money-types';

let cached: SeasonMoneyPanel | null = null;

export function getSeasonMoneyPanel(): SeasonMoneyPanel {
  if (cached) return cached;
  const profitOf = (show: unknown) => {
    try { return buildMobileProfitability(show as Parameters<typeof buildMobileProfitability>[0]); } catch (e) {
      console.warn(`biz season panel: no site profitability for ${(show as { slug?: string }).slug}: ${(e as Error).message}`);
      return null;
    }
  };
  try {
  cached = buildSeasonPanel({
    commercial: (commercialData as { shows: object }).shows,
    shows: (showsData as unknown as { shows: object[] }).shows,
    grosses: grossesData,
    grossesHistory: grossesHistoryData,
    today: getMarketDate('broadway'),
    profitOf,
    seasonProfile,
  }) as SeasonMoneyPanel;
  } catch (e) {
    // The email fails loudly on a broken season table; a site build must not (review, Dec 18). The
    // sections hide and the build log says why.
    console.warn(`::warning::biz season panel left out: ${(e as Error).message}`);
    cached = { season: '', scoreboard: null, box: null };
  }
  return cached;
}
