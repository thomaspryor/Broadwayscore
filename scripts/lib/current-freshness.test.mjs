import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeFreshnessHighSeverity, freshnessSettledByHealth } from './digest-snapshots.js';
import { readCurrentFreshness } from '../check-show-freshness.js';

const NOW = Date.parse('2026-12-31T22:39:15Z');

// BRO-10359: on 2026-12-31 the repairs had filled the listed tour's ticket link, the
// report was from 14:11, and the 22:39 check still showed a gap in the digest.
test('readCurrentFreshness: a gap filled after the report was written is not listed; a new one is', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-freshness-'));
  try {
    const show = (id, extra) => ({ id, title: id, status: 'open', images: { poster: 'https://x.test/p.jpg' },
      synopsis: 'Two sisters in a northern kingdom are parted by a secret, and one of them sets out through the snow to bring the other home before winter settles for good.', ...extra });
    const write = (shows) => fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify({ shows }));
    const listed = () => (summarizeFreshnessHighSeverity(readCurrentFreshness({ dataDir: dir, imagesDir: dir, now: NOW }).snapshot) || { keys: [] }).keys;
    fs.writeFileSync(path.join(dir, 'freshness-report.json'), JSON.stringify({ generatedAt: new Date(NOW - 8 * 3600e3).toISOString(),
      dataQuality: { hasIssues: [{ id: 'frozen', title: 'Frozen', issues: [{ type: 'missing_tickets', severity: 'high' }] }] } }));
    // no show data here: the stored report is all there is
    assert.deepEqual(listed(), ['frozen:tickets']);
    write([show('frozen', { officialUrl: 'https://theatre.test/frozen' })]);
    assert.deepEqual(listed(), []);
    write([show('frozen', { officialUrl: 'https://theatre.test/frozen' }), show('newer'), show('ended', { closingDate: '2020-01-01' }), show('later', { status: 'announced' })]);
    assert.deepEqual(listed(), ['newer:tickets']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('freshnessSettledByHealth: only a newer health check without the row overrules the report', () => {
  const report = { generatedAt: '2026-12-31T14:11:37Z' };
  const row = 'Data freshness: shows missing poster/synopsis/tickets';
  const health = (generatedAt, warns = [], errors = []) => ({ generatedAt, errors, warns });
  assert.equal(freshnessSettledByHealth(report, health('2026-12-31T22:39:15Z'), row), true);
  assert.equal(freshnessSettledByHealth(report, health('2026-12-31T22:39:15Z', [{ name: row }]), row), false);
  assert.equal(freshnessSettledByHealth(report, health('2026-12-31T10:00:00Z'), row), false);
  for (const h of [null, {}, { generatedAt: '2026-12-31T22:39:15Z' }]) assert.equal(freshnessSettledByHealth(report, h, row), false);
});
