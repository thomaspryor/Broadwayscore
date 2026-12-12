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
test('WET adapter keeps a roundup post dated on the day-10 press night and drops an old one', async () => {
  const modPath = require.resolve('../wet-roundup-discover');
  const real = require.cache[modPath];
  const run = async (date) => {
    require.cache[modPath] = { id: modPath, filename: modPath, loaded: true, exports: { discoverWetRoundupRows: async () => ({ rows: [], post: { date, link: 'https://www.westendtheatre.com/x' } }) } };
    const { wetRoundupAdapter } = require('./west-end-adapters.js');
    try { return await wetRoundupAdapter().discover({ show: { ...show, category: 'west-end' }, fetchText: async () => '' }); } catch (e) { return `threw:${e.message}`; }
  };
  try {
    // dated near press night: passes the date gate, so it reaches row parsing (which throws on zero rows) instead of returning []
    assert.notDeepEqual(await run('2026-03-11T10:00:00'), []);
    assert.deepEqual(await run('2011-03-11T10:00:00'), []);
  } finally { if (real) require.cache[modPath] = real; else delete require.cache[modPath]; }
});
