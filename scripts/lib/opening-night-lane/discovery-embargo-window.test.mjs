import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { pageDatedNear } = require('./discovery.js');
const page = (d) => `<html><head><meta property="article:published_time" content="${d}T20:00:00Z"></head></html>`;
// Opening 2026-03-01, press night embargoed 10 days later (validator allows up to 30).
const show = { id: 'x', category: 'broadway', openingDate: '2026-03-01', reviewEmbargoAt: '2026-03-11T21:00:00-04:00' };
test('page dated on the day-10 press night is near', () => assert.equal(pageDatedNear(page('2026-03-11'), show), true));
test('page dated at opening is still near', () => assert.equal(pageDatedNear(page('2026-03-02'), show), true));
test('an old production page stays rejected', () => assert.equal(pageDatedNear(page('2011-03-11'), show), false));
test('string anchor keeps old behaviour', () => assert.equal(pageDatedNear(page('2026-03-11'), '2026-03-01'), false));
test('West End WET adapter uses the same window', () => {
  const src = require('fs').readFileSync(require.resolve('./west-end-adapters.js'), 'utf8');
  assert.ok(!/<= 7 \* 86400e3/.test(src), 'hard-coded 7-day opening window removed');
});
