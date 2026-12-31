import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { summarizeFreshnessHighSeverity, freshnessSettledByHealth } from './digest-snapshots.js';
import { readCurrentFreshness } from '../check-show-freshness.js';

const require = createRequire(import.meta.url);
const NOW = Date.parse('2026-12-31T22:39:15Z');
const REPORT_AT = '2026-12-31T14:11:37.330Z';
const DATA_AT = '2026-12-31T22:00:42.651Z';
const SYNOPSIS = 'Two sisters in a northern kingdom are parted by a secret, and one of them sets out through the snow to bring the other home before winter settles for good.';
const show = (id, extra) => ({ id, title: id, status: 'open', images: { poster: 'https://x.test/p.jpg' }, synopsis: SYNOPSIS, ...extra });
const linked = (id) => show(id, { officialUrl: 'https://theatre.test/x' });

// A data folder with a report that lists `tour`, plus the given shows.
function withData({ shows, dataAt = DATA_AT, reportAt = REPORT_AT }, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'current-freshness-'));
  try {
    fs.writeFileSync(path.join(dir, 'freshness-report.json'), JSON.stringify({ generatedAt: reportAt,
      dataQuality: { hasIssues: [{ id: 'tour', title: 'Tour', issues: [{ type: 'missing_tickets', severity: 'high' }] }] } }));
    if (shows) fs.writeFileSync(path.join(dir, 'shows.json'), JSON.stringify({ _meta: { lastUpdated: dataAt }, shows }));
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const listed = (dir) => (summarizeFreshnessHighSeverity(readCurrentFreshness({ dataDir: dir, imagesDir: dir, now: NOW }).snapshot) || { keys: [] }).keys;

// BRO-10359: on 2026-12-31 the repairs had filled the listed tour's ticket link, the
// report was from 14:11, and the 22:39 check still showed a gap in the digest.
test('readCurrentFreshness: a gap filled after the report was written is not listed; a new one is', () => {
  withData({}, (dir) => assert.deepEqual(listed(dir), ['tour:tickets'], 'no show data: the stored report is all there is'));
  withData({ shows: [linked('tour')] }, (dir) => assert.deepEqual(listed(dir), []));
  withData({ shows: [linked('tour'), show('newer'), show('ended', { closingDate: '2020-01-01' }), show('later', { status: 'announced' })] },
    (dir) => assert.deepEqual(listed(dir), ['newer:tickets']));
});

test('readCurrentFreshness: a show copy older than the report never clears it, and an old copy alone is stale', () => {
  withData({ shows: [linked('tour')], dataAt: '2026-12-31T09:00:00Z' }, (dir) => assert.deepEqual(listed(dir), ['tour:tickets']));
  withData({ shows: [linked('tour')], dataAt: '2026-12-28T09:00:00Z', reportAt: '2026-12-27T09:00:00Z' },
    (dir) => assert.equal(readCurrentFreshness({ dataDir: dir, imagesDir: dir, now: NOW }).status, 'stale'));
});

test('the health check row and the age check both use the current list', () => {
  const hc = require('../health-check.js');
  withData({ shows: [linked('tour')] }, (dir) => {
    const [row] = hc.checkDataFreshnessGaps({ dataDir: dir, now: NOW });
    assert.equal(row.status, 'pass');
    assert.doesNotMatch(row.message, /^Skipped/);
  });
  const aged = fs.readFileSync(new URL('../check-freshness-gaps-aged.js', import.meta.url), 'utf8');
  assert.match(aged, /readCurrentFreshness\(\{ dataDir, now \}\)/);
  assert.doesNotMatch(aged, /readFileSync\([^)]*freshness-report/);
});

test('freshnessSettledByHealth: only a check on newer show data, without the row, overrules the report', () => {
  const row = require('./digest-autofix.js').ROLLUP_ROW_NAMES.freshness;
  assert.equal(row, require('../health-check.js').DATA_FRESHNESS_GAPS_CHECK);
  const report = { generatedAt: REPORT_AT };
  const health = (showDataAt, warns = []) => ({ generatedAt: '2026-12-31T22:39:15Z', showDataAt, errors: [], warns });
  assert.equal(freshnessSettledByHealth(report, health(DATA_AT), row), true);
  assert.equal(freshnessSettledByHealth(report, health(DATA_AT, [{ name: row }]), row), false);
  assert.equal(freshnessSettledByHealth(report, health('2026-12-31T14:00:00Z'), row), false, 'the check finished later but read older data');
  for (const h of [null, {}, health(undefined), { showDataAt: DATA_AT }]) assert.equal(freshnessSettledByHealth(report, h, row), false);
  const sender = fs.readFileSync(new URL('../send-morning-digest.js', import.meta.url), 'utf8');
  assert.match(sender, /sections\.freshness = freshnessSettledByHealth\(r\.snapshot, sections\.health, [^\n]*ROLLUP_ROW_NAMES\.freshness\)/);
});
