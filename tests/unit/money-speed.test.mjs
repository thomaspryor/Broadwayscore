import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { evaluate, factOnSite } = createRequire(import.meta.url)('../../scripts/lib/money-speed.js');
const NOW = Date.parse('2026-12-11T12:00:00Z');
describe('money speed', () => {
  it('matches claimed values within 2%', () => {
    assert.ok(factOnSite({ capitalization: 16000000 }, 'capitalization', 16000000));
    assert.ok(!factOnSite({ capitalization: 12000000 }, 'capitalization', 16000000));
    assert.ok(!factOnSite({}, 'capitalization', 16000000));
  });
  it('stamps landing time and flags waits over 48h', () => {
    const entries = [
      { slug: 'a', url: 'u1', fields: { capitalization: 16000000 }, sourceDate: '2026-12-11', onSiteAt: null },
      { slug: 'b', url: 'u2', fields: { weeklyRunningCost: 765000 }, sourceDate: '2026-12-01', onSiteAt: null },
      { slug: 'c', url: 'u3', fields: { netLoss: 5000000 }, sourceDate: '2026-12-01', onSiteAt: '2026-12-02T00:00:00Z' },
    ];
    const r = evaluate(entries, { a: { capitalization: 16000000 }, b: {}, c: { netLoss: 5000000 } }, NOW);
    assert.equal(r.newlyOnSite.length, 1);
    assert.equal(r.rows[0].onSite, true);
    assert.equal(r.rows[1].onSite, false);
    assert.deepEqual(r.alerts.map(a => a.slug), ['b']); // c landed after 24h, within the 48h budget
  });
});
