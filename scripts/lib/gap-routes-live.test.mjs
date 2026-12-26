// LIVE-DATA-LANE: scraper.freeTiersForUrl checks for a local cookie jar (data/cookies/), untracked core data.
// Moved out of gap-routes.test.mjs (BRO-8529) so that file's class guards stay in test.yml's blocking batch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const T = require('./gap-strategy-table.js');
const S = require('./scraper.js');

const no = (reason) => ({ ok: false, reason });
const ok = { ok: true, reason: 'ok' };

test('Talkin Broadway (Cloudflare managed) has no free tier, so it routes to the paid fetch', () => {
  assert.deepEqual(S.freeTiersForUrl('https://www.talkinbroadway.com/page/2026/x.html'), []);
  assert.ok(S.freeTiersForUrl('https://www.timeout.com/x').some((t) => t.startsWith('playwright')), 'other hosts keep their free tiers');
  const r = T.selectStrategy({ gapClass: 'TRUNCATED_OTHER', hasUrl: true, hasAdapter: false, freeTierOk: false, showAgeDays: 400, eligible: (s) => (s === 'PAID_FETCH' ? ok : no('x')) });
  assert.equal(r.strategy, 'PAID_FETCH');
});
