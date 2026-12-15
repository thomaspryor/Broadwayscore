/**
 * BRO-8330 RECHECK-AFTER acceptance: with ScrapingBee off (switch 2026-11-26, Mac .env leak fixed
 * and BRO-9399 fail-closed landed 2026-12-15 17:15Z), the account meter shows ~0 credits a day.
 * Reads the billing-meter number (providers.scrapingbee.dayCredits in provider-spend-daily.jsonl),
 * not the per-call ledger, because the 12-10..12-13 leak (~71k credits) was invisible to the ledger.
 * Reads LIVE repo data on purpose (like verify-bd-shadow-cap.test.mjs); red = the claim is disproven.
 *
 * A row's dayCredits is the cycleUsed delta up to its readAt (~1 day after `day`), so day 2026-12-15
 * is the first row whose whole interval is after the fix. Window stops before the 12-24 renewal,
 * where a cycle reset or cancellation makes the delta meaningless.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const LEDGER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data', 'audit', 'provider-spend-daily.jsonl');
const FIRST_DAY = '2026-12-15';
const LAST_DAY = '2026-12-22';
// The meter read itself is free; post-fix the honest number is 0. 100 leaves room for meter rounding only
// (pre-leak off-days ran 148-432, so this also proves the residual trickle stopped).
const CEILING = 100;
const NEED_DAYS = 5;
const CHECKABLE_FROM = Date.parse('2026-12-21T00:00:00Z');
// After this, too few measured days is a failure (meter broken or never read), not ledger lag.
const LAG_GRACE_UNTIL = Date.parse('2026-12-23T00:00:00Z');

function sbOffDays(rows) {
  return rows
    .filter((r) => r.day >= FIRST_DAY && r.day <= LAST_DAY && r.providers?.scrapingbee?.status === 'ok'
      && Number.isFinite(r.providers.scrapingbee.dayCredits))
    // A retimed row (short-gap re-run) is pro-rated to 24h, so a raw 50 over 2h reads as 600; take the smaller
    // of the raw window delta and the 24h rate so a re-run can't false-red and a long gap still counts per day.
    .map((r) => {
      const sb = r.providers.scrapingbee;
      const credits = sb.retimed && Number.isFinite(sb.windowCredits) ? Math.min(sb.dayCredits, sb.windowCredits) : sb.dayCredits;
      return { day: r.day, credits };
    });
}

test('ScrapingBee meter stays ~0 credits/day after the fail-closed fix', {
  skip: Date.now() < CHECKABLE_FROM && 'not checkable before 2026-12-21',
}, (t) => {
  const rows = fs.readFileSync(LEDGER, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const days = sbOffDays(rows);
  if (days.length < NEED_DAYS) {
    if (Date.now() < LAG_GRACE_UNTIL) { t.skip(`ledger lag: ${days.length} measured day(s) since ${FIRST_DAY}, need ${NEED_DAYS}`); return; }
    assert.fail(`only ${days.length} measured ScrapingBee day(s) in ${FIRST_DAY}..${LAST_DAY}, need ${NEED_DAYS}`);
  }
  assert.ok(days.some((d) => d.day === FIRST_DAY), `no measured row for ${FIRST_DAY}, the first fully post-fix interval`);
  for (const d of days) assert.ok(d.credits < CEILING, `${d.day}: ${d.credits} ScrapingBee credits >= ${CEILING}`);
});
