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
