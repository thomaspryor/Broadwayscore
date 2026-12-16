// BRO-9386: a one-hour scanner burst (home-page referer, many slugs) must not raise the route-flood alert;
// the same number of distinct dead links spread over pages that hold them still must.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { analyze, SCANNER_BURST_MIN } = createRequire(import.meta.url)('./lib/four-oh-four-watch.js');

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const row = (i, referer, ua = UA, hour = '10') => ({
  requestId: `r${i}${referer}`, statusCode: 404, route: '/show/[slug]', requestPath: `/show/guess-${i}`,
  timestamp: `2026-12-15T${hour}:${String(i % 60).padStart(2, '0')}:00.000Z`, requestReferer: referer, clientUserAgent: ua,
});

test('home-page-referer burst is reported but not alerted', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  const r = analyze(rows);
  assert.equal(r.alerts.filter((a) => a.kind === 'route-flood').length, 0);
  assert.equal(r.routes[0].scannerDistinct, 80);
});

test('the same volume from real pages still alerts', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, `https://broadwayscorecard.com/show/page-${i}`));
  assert.equal(analyze(rows).alerts.filter((a) => a.kind === 'route-flood').length, 1);
});

test('a few dead links from the home page stay counted', () => {
  const rows = Array.from({ length: SCANNER_BURST_MIN - 1 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  assert.equal(analyze(rows).routes[0].distinct, SCANNER_BURST_MIN - 1);
});

test('spread over many hours, home-page referer is not a burst', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, 'https://broadwayscorecard.com/', UA, String(i % 24).padStart(2, '0')));
  assert.equal(analyze(rows).alerts.filter((a) => a.kind === 'route-flood').length, 1);
});

test('a burst hour that also has other-referer traffic on the route is not suppressed', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  for (let i = 0; i < 40; i++) rows.push(row(900 + i, 'https://www.google.com/'));
  assert.equal(analyze(rows).alerts.filter((a) => a.kind === 'route-flood').length, 1);
});

test('a path also requested by a real visitor is not hidden as scanner traffic', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  rows.push({ ...row(0, 'https://www.google.com/'), requestId: 'real' });
  const r = analyze(rows);
  assert.equal(r.routes[0].scannerDistinct, 79);
  assert.equal(r.routes[0].distinct, 1);
});

test('a crawler-UA home-page burst is not treated as a scanner', () => {
  const rows = Array.from({ length: 80 }, (_, i) => row(i, 'https://broadwayscorecard.com/', 'Mozilla/5.0 (compatible; AhrefsBot/7.0)'));
  assert.equal(analyze(rows).alerts.filter((a) => a.kind === 'route-flood').length, 1);
});

test('exactly 25% other-referer traffic still counts as a scanner hour', () => {
  const rows = Array.from({ length: 40 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  for (let i = 0; i < 10; i++) rows.push(row(500 + i, 'https://www.google.com/'));
  assert.equal(analyze(rows).routes.find((x) => x.scannerDistinct).scannerDistinct, 40);
});

test('repeat hits on one unrelated 404 do not defeat suppression, and the summary shows the scanner count', () => {
  const rows = Array.from({ length: 40 }, (_, i) => row(i, 'https://broadwayscorecard.com/'));
  for (let i = 0; i < 30; i++) rows.push({ ...row(700, 'https://www.google.com/'), requestId: `rep${i}` });
  const { analyze: an, renderSummary } = createRequire(import.meta.url)('./lib/four-oh-four-watch.js');
  const r = an(rows);
  assert.equal(r.routes[0].scannerDistinct, 40);
  assert.match(renderSummary(r), /from a scanner burst/);
});
