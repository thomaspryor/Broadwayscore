/**
 * Our e2e and visual-QA runs hit production with mocked save failures and fake
 * signed-in users. Their errors reached production Sentry as reader errors:
 * 14 of 23 events in the Dec 4-11 weekly report (BRO-9261). Two layers keep
 * them out: AnalyticsWrapper skips Sentry for robot browsers, and the shared
 * e2e fixture aborts Sentry's hosts. Imports the real code (CLAUDE.md §15).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isRobotSignals } from '../../src/lib/ads';
import { MONITORING_URL_RE, AD_NETWORK_URL_RE } from '../e2e/helpers/test';

const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1';

test('isRobotSignals: webdriver and headless/auditor agents are robots', () => {
  assert.equal(isRobotSignals({ webdriver: true, userAgent: CHROME_UA }), true);
  assert.equal(isRobotSignals({ webdriver: false, userAgent: CHROME_UA.replace('Chrome/', 'HeadlessChrome/') }), true);
  assert.equal(isRobotSignals({ userAgent: 'Mozilla/5.0 Chrome-Lighthouse' }), true);
});

test('isRobotSignals: real readers are not robots', () => {
  assert.equal(isRobotSignals({ webdriver: false, userAgent: CHROME_UA }), false);
  assert.equal(isRobotSignals({ webdriver: undefined, userAgent: IPHONE_UA }), false);
  assert.equal(isRobotSignals({}), false);
});

test('AnalyticsWrapper skips the Sentry loader for robot browsers', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'src', 'components', 'AnalyticsWrapper.tsx'), 'utf-8');
  const guard = src.indexOf('isRobotSignals({ webdriver: navigator.webdriver');
  const loader = src.indexOf('browser.sentry-cdn.com');
  assert.ok(guard > 0, 'AnalyticsWrapper must call isRobotSignals before loading Sentry');
  assert.ok(guard < loader, 'the robot check must come before the Sentry CDN script is added');
});

test('MONITORING_URL_RE blocks Sentry CDN and ingest hosts', () => {
  for (const u of [
    'https://browser.sentry-cdn.com/8.52.1/bundle.min.js',
    'https://o4508.ingest.us.sentry.io/api/4508/envelope/?sentry_key=x',
    'https://sentry.io/api/1/store/',
  ]) {
    assert.ok(MONITORING_URL_RE.test(u), u);
  }
});

test('MONITORING_URL_RE leaves our own and other hosts alone', () => {
  for (const u of [
    'https://broadwayscorecard.com/?q=sentry.io',
    'https://us.i.posthog.com/flags',
    'https://notsentry.io.evil.example/',
    'https://tcbkoevwfemkicrwpypb.supabase.co/rest/v1/watchlist',
  ]) {
    assert.ok(!MONITORING_URL_RE.test(u), u);
  }
  assert.ok(AD_NETWORK_URL_RE instanceof RegExp);
});

test('the shared e2e fixture routes Sentry hosts to abort', () => {
  const src = readFileSync(join(__dirname, '..', 'e2e', 'helpers', 'test.ts'), 'utf-8');
  assert.match(src, /context\.route\(MONITORING_URL_RE,\s*\(route\)\s*=>\s*route\.abort\(/);
});
