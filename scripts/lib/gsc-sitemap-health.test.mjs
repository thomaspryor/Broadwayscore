import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { readSitemaps, loadRobots, sitemapReport, describeDownloads } = require('./gsc-sitemap-health.js');

const site = 'https://broadwayscorecard.com';
const property = 'sc-domain:broadwayscorecard.com';
const url = i => site + '/sitemap/' + i + '.xml';
const line = i => 'Sitemap: ' + url(i);
const list = n => Array.from({ length: n }, (_, i) => line(i)).join('\n');
const now = Date.parse('2026-12-22T00:00:00Z');
const row = {
  path: url(0), errors: '0', warnings: '0',
  lastSubmitted: '2026-11-07T04:13:10.650Z', lastDownloaded: '2026-12-01T12:00:00Z',
};
const report = (rows, robots = list(1)) => sitemapReport(rows, robots, now);
const state = edits => report([{ ...row, ...edits }]).downloadEvidence.shards[0].state;

test('nine submitted records with zero errors do not establish a single download', () => {
  const rows = Array.from({ length: 9 }, (_, i) => ({
    path: url(8 - i), lastSubmitted: row.lastSubmitted, errors: '0', warnings: '0',
  }));
  const r = report(readSitemaps({ sitemap: rows }), list(9));
  assert.equal(r.count, 9);
  assert.equal(r.staleOrphanSitemap, false);
  assert.equal(r.sitemaps[0].errors, '0');
  assert.equal(r.sitemaps[0].lastDownloaded, null);
  assert.equal(r.downloadEvidence.downloaded, 0);
  assert.equal(r.downloadEvidence.incomplete, true);
  assert.deepEqual(r.downloadEvidence.shards.map(s => s.state), Array(9).fill('no_download'));
  assert.match(describeDownloads(r.downloadEvidence), /^0\/9 downloads confirmed since submission, 0 pending, 9 unconfirmed/);
  assert.equal(state({ lastDownloaded: null }), 'no_download');
  assert.equal(state({ lastSubmitted: null }), 'no_submission');
  assert.equal(state({ lastSubmitted: null, lastDownloaded: null }), 'no_download');
});

test('pending takes priority, other non-boolean values cannot confirm a read', () => {
  assert.equal(state({ isPending: true, lastSubmitted: 'broken' }), 'pending');
  assert.equal(state({ isPending: false }), 'downloaded');
  for (const isPending of [0, 'true', 'false', null]) {
    assert.equal(state({ isPending }), 'invalid_record');
    assert.equal(report([{ ...row, isPending }]).sitemaps[0].isPending, null);
  }
});

test('compare actual instants at submission, resubmission and the reporting clock', () => {
  assert.equal(state({}), 'downloaded');
  assert.equal(state({ lastDownloaded: '2026-11-06T23:13:10.65-05:00' }), 'downloaded');
  assert.equal(state({ lastDownloaded: '2026-11-07T04:13:10.649999999Z' }), 'older_download');
  assert.equal(state({ lastDownloaded: '2026-12-22T00:00:00Z' }), 'downloaded');
  assert.equal(state({ lastSubmitted: '2024-02-29T23:59:59+04:30' }), 'downloaded');
  for (const v of [7, {}, true, 'not a date', '2026-12-22T00:00:00.000000001Z', '2026-12-24T12:00:00Z',
    '2026-02-29T12:00:00Z', '2026-02-30T00:00:00Z', '2026-11-31T04:00:00Z',
    '2026-11-07', '2026-11-07T04:13:10', '2026-11-07T24:00:00Z', '2026-11-07T04:10:00+24:00']) {
    assert.equal(state({ lastDownloaded: v }), 'invalid_date');
    assert.equal(state({ lastSubmitted: v }), 'invalid_date');
  }
});

test('missing and repeated records, legacy root, unexpected and unsafe paths stay separate', () => {
  const extra = [site + '/sitemap.xml', url(5), url(1) + '?secret=abc', 'https://foreign.invalid/secret', {}, null];
  const rows = [row, row, { ...row, path: url(2), isPending: true }, { ...row, path: url(3) },
    ...extra.map(path => ({ ...row, path, errors: '1' }))];
  const r = report(rows, list(4).split('\n').reverse().join('\r\n'));
  assert.equal(r.staleOrphanSitemap, true);
  assert.equal(report(rows.slice(5)).staleOrphanSitemap, false);
  assert.equal(r.count, rows.length);
  assert.equal(r.downloadEvidence.unlisted, 6);
  assert.doesNotMatch(JSON.stringify(r), /foreign|secret/);
  assert.deepEqual(r.downloadEvidence.shards.map(s => s.state), ['duplicate_record', 'missing_record', 'pending', 'downloaded']);
  assert.match(describeDownloads(r.downloadEvidence), /^1\/4 downloads confirmed since submission, 1 pending, 2 unconfirmed, 6 unlisted/);
});

test('a stale root cannot make complete shard evidence incomplete', () => {
  const active = Array.from({ length: 9 }, (_, i) => ({ ...row, path: url(i) }));
  const r = report([...active, { path: site + '/sitemap.xml', errors: '1' }], list(9));
  assert.equal(r.staleOrphanSitemap, true);
  assert.equal(r.downloadEvidence.unlisted, 1);
  assert.equal(r.downloadEvidence.incomplete, false);
  assert.equal(r.downloadEvidence.downloaded, 9);
  assert.equal(report(active, null).downloadEvidence.incomplete, true);
});

test('positive, missing and invalid counters are distinct and independent of reads', () => {
  for (const v of [0, '0', 1, '1', 150, '9223372036854775807']) {
    const r = report([{ ...row, errors: v, warnings: v }]);
    assert.equal(r.sitemaps[0].warnings, v);
    assert.equal(r.downloadEvidence.errorRecords, v === 0 || v === '0' ? 0 : 1);
    assert.equal(r.downloadEvidence.warningRecords, r.downloadEvidence.errorRecords);
    assert.equal(r.downloadEvidence.unknownCounters, 0);
    assert.equal(r.downloadEvidence.downloaded, 1);
  }
  for (const v of [undefined, null, -1, '01', '1e5', '3.1', 2.5, '9223372036854775808', 2 ** 54, true, {}]) {
    const r = report([{ ...row, errors: v, warnings: '2' }]);
    assert.equal(r.sitemaps[0].errors, null);
    assert.equal(r.downloadEvidence.unknownCounters, 1);
    assert.equal(r.downloadEvidence.warningRecords, 1);
    assert.match(describeDownloads(r.downloadEvidence), /missing or invalid counts: 1/);
  }
});

test('an unavailable, incomplete or unsafe inventory never produces a denominator', () => {
  for (const body of [null, '', 'User-agent: *', line(1), list(2) + '\n' + line(0), line(0) + '\n' + line(2),
    ...['Sitemap:', 'Sitemap : ' + url(1), line('01'), 'Sitemap: http://other.invalid/',
      line(1) + '?x', line(1) + '#x', line(1) + ' garbage', 'Sitemap: /sitemap/1.xml', '<html>'].map(x => line(0) + '\n' + x)]) {
    const d = report([row], body).downloadEvidence;
    assert.equal(d.inventory, 'unverified');
    assert.equal(d.downloaded, null);
    assert.equal(d.expected, null);
    assert.match(describeDownloads(d), /coverage unknown/);
    assert.doesNotMatch(describeDownloads(d), /NaN|\/|other\.invalid/);
  }
  assert.equal(report([row], '  sITEMAP:\t' + url(0) + ' # entry').downloadEvidence.downloaded, 1);
});

test('reject malformed GSC envelopes and invalid clock inputs before reporting', () => {
  assert.deepEqual(readSitemaps({}), []);
  assert.deepEqual(readSitemaps({ sitemap: [] }), []);
  assert.throws(() => readSitemaps({ sitemap: [row], error: {} }), /Invalid Search Console/);
  for (const v of [null, true, [], { sitemaps: [] }, { error: {} }, { sitemap: [null] }, { sitemap: [[]] }, { sitemap: null }]) {
    assert.throws(() => readSitemaps(v), /Invalid Search Console/);
  }
  assert.throws(() => report(null), /Invalid Search Console/);
  for (const n of [NaN, Infinity, -1, 1.2]) assert.throws(() => sitemapReport([], '', n), /Invalid clock/);
});

test('only the fixed public robots file is requested, no credentials, redirects or long wait', async t => {
  const timer = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const get = t.mock.method(globalThis, 'fetch', async () => new Response(list(1)));
  assert.equal(await loadRobots(site, 'sc-domain:other.invalid'), null);
  assert.equal(await loadRobots('https://other.invalid', property), null);
  assert.equal(get.mock.calls.length, 0);
  assert.equal(await loadRobots(site, property), list(1));
  assert.equal(get.mock.calls.length, 1);
  assert.deepEqual(timer.mock.calls[0].arguments, [8000]);
  const [path, opts] = get.mock.calls[0].arguments;
  assert.equal(path, site + '/robots.txt');
  assert.deepEqual(Object.keys(opts).sort(), ['redirect', 'signal']);
  assert.equal(opts.redirect, 'error');
  assert.ok(opts.signal instanceof AbortSignal);
  for (const result of [new Response('', { status: 503 }), new Response('', { status: 302 }),
    new Response(list(1), { headers: { 'Content-Type': 'text/html' } })]) {
    get.mock.mockImplementation(async () => result);
    assert.equal(await loadRobots(site, property), null);
  }
  get.mock.mockImplementation(async () => { throw new Error('timeout'); });
  assert.equal(await loadRobots(site, property), null);
});
