import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { evaluate, factOnSite, speedAlertRows, ALERT_WINDOW_DAYS } = createRequire(import.meta.url)('../../scripts/lib/money-speed.js');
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
  it('alert rows: only facts still off the site, within the 14-day window (BRO-9377)', () => {
    const rows = speedAlertRows([
      { slug: 'late-but-live', fields: ['capitalization'], onSite: true, hours: 60, url: 'u1' },
      { slug: 'waiting', fields: ['weeklyRunningCost'], onSite: false, hours: 72, url: 'https://x/y' },
      { slug: 'old-news', fields: ['netLoss'], onSite: false, hours: ALERT_WINDOW_DAYS * 24 + 1, url: 'u3' },
      { slug: 'edge', fields: ['recouped'], onSite: false, hours: ALERT_WINDOW_DAYS * 24, url: '' },
    ]);
    assert.deepEqual(rows, [
      'waiting [weeklyRunningCost] not on the site 72h after its source date (https://x/y)',
      `edge [recouped] not on the site ${ALERT_WINDOW_DAYS * 24}h after its source date`,
    ]);
    assert.deepEqual(speedAlertRows(undefined), []);
  });
});
