#!/usr/bin/env node
// Read-only (BRO-7691): exits 0 once the US App Store rating is above 4.5 from at least 10 ratings, the bar
// for bringing back the paid app ads question. Exit 1 below the bar, 3 when Apple gives no answer.
'use strict';
require('./lib/cli-help').exitOnHelp(module);

const BAR = { above: 4.5, minRatings: 10 };
const meetsBar = ({ average, count }) => count >= BAR.minRatings && average > BAR.above;

async function main() {
  const res = await fetch('https://itunes.apple.com/lookup?id=6760090370&country=us', { signal: AbortSignal.timeout(20000) });
  const app = res.ok ? (await res.json()).results?.[0] : null;
  if (!app) { console.error(`NO ANSWER from the App Store (HTTP ${res.status})`); return 3; }
  const now = { average: Number(app.averageUserRating) || 0, count: Number(app.userRatingCount) || 0 };
  const ok = meetsBar(now);
  console.log(`${ok ? 'MET' : 'NOT YET'}: ${now.average.toFixed(2)} from ${now.count} ratings (needs above ${BAR.above} from ${BAR.minRatings}+)`);
  return ok ? 0 : 1;
}

module.exports = { meetsBar };
if (require.main === module) main().then((c) => { process.exitCode = c; }, (e) => { console.error(e.message); process.exitCode = 3; });
