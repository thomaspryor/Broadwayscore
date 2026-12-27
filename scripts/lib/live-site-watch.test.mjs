import { test } from 'node:test';
import assert from 'node:assert/strict';
import { judgeAttempt, combineAttempts, escalateSiteDown, exitCodeFor, plainSentence, isBadSubresource, PAGE_SPECS } from './live-site-watch.mjs';

const spec = { label: 'Show page', minBadges: 1, minText: 2500 };
const healthy = { status: 200, navError: null, pageErrors: [], badSubresources: [], badgeCount: 12, badBadges: [], brokenImages: 0, textLength: 9000, badTextSample: '', titleText: 'Hamilton' };
const j = (over) => judgeAttempt({ ...healthy, ...over }, spec);

test('healthy page is ok', () => assert.equal(j({}).verdict, 'ok'));
test('404 is broken', () => assert.equal(j({ status: 404 }).verdict, 'broken'));
test('403 and 429 are inconclusive, never broken', () => {
  assert.equal(j({ status: 403 }).verdict, 'inconclusive');
  assert.equal(j({ status: 429 }).verdict, 'inconclusive');
});
test('navigation timeout is inconclusive', () => assert.equal(j({ status: 0, navError: 'Timeout 45000ms' }).verdict, 'inconclusive'));
test('removed score badges is broken', () => assert.equal(j({ badgeCount: 0 }).verdict, 'broken'));
test('non-numeric badge is broken', () => assert.equal(j({ badBadges: ['NaN'] }).verdict, 'broken'));
test('NaN text is broken', () => assert.equal(j({ badTextSample: 'NaN' }).verdict, 'broken'));
test('near-blank page is broken', () => assert.equal(j({ textLength: 200 }).verdict, 'broken'));
test('broken posters are broken', () => assert.equal(j({ brokenImages: 3 }).verdict, 'broken'));
test('script error is broken', () => assert.equal(j({ pageErrors: ['TypeError: x'] }).verdict, 'broken'));
test('5xx is an outage, not yet broken', () => assert.equal(j({ status: 502 }).verdict, 'outage'));
test('a zero-badge floor still checks text length', () => assert.equal(judgeAttempt({ ...healthy, badgeCount: 0, textLength: 10 }, { ...spec, minBadges: 0 }).verdict, 'broken'));

test('subresource filter ignores favicons, insights and third parties', () => {
  assert.equal(isBadSubresource({ sameOrigin: true, status: 404, url: 'https://x/favicon.ico' }), false);
  assert.equal(isBadSubresource({ sameOrigin: false, status: 500, url: 'https://cdn/x.js' }), false);
  assert.equal(isBadSubresource({ sameOrigin: true, status: 404, url: 'https://x/_next/static/a.js' }), true);
});

test('combine: a good retry wins over a blip', () => {
  assert.equal(combineAttempts([{ verdict: 'broken', problems: ['x'] }, { verdict: 'ok', problems: [] }]).verdict, 'ok');
});
test('combine: two 5xx in a row is a real outage', () => {
  assert.equal(combineAttempts([{ verdict: 'outage', problems: ['5xx'] }, { verdict: 'outage', problems: ['5xx'] }]).verdict, 'broken');
});
test('combine: outage then bot block stays inconclusive', () => {
  assert.equal(combineAttempts([{ verdict: 'outage', problems: ['a'] }, { verdict: 'inconclusive', problems: ['b'] }]).verdict, 'inconclusive');
});
test('combine: two real failures are broken', () => {
  assert.equal(combineAttempts([{ verdict: 'broken', problems: ['a'] }, { verdict: 'broken', problems: ['b'] }]).verdict, 'broken');
});

test('exit codes: 0 healthy, 1 broken wins over inconclusive, 2 only when blind', () => {
  assert.equal(exitCodeFor([{ verdict: 'ok' }]), 0);
  assert.equal(exitCodeFor([{ verdict: 'ok' }, { verdict: 'broken' }, { verdict: 'inconclusive' }]), 1);
  assert.equal(exitCodeFor([{ verdict: 'ok' }, { verdict: 'inconclusive' }]), 2);
});
test('plain sentence names the page and first problem', () => {
  const s = plainSentence([{ verdict: 'broken', label: 'Critics (phone)', problems: ['the page is nearly blank'] }]);
  assert.match(s, /Critics \(phone\).*nearly blank/);
  assert.equal(plainSentence([{ verdict: 'ok' }]), '');
});
test('specs: every page that must show scores needs at least one badge or text floor', () => {
  for (const p of PAGE_SPECS) assert.ok(p.minText >= 1000, p.path);
  assert.ok(PAGE_SPECS.filter((p) => p.minBadges >= 1).length >= 4);
});

test('navigation errors carry the neterr flag', () => assert.equal(j({ status: 0, navError: 'net::ERR' }).neterr, true));
test('every page failing to answer escalates to broken (site down)', () => {
  const r = (extra) => ({ verdict: 'inconclusive', label: 'x', problems: ['t'], neterr: true, ...extra });
  const down = escalateSiteDown([r(), r(), r(), r()]);
  assert.ok(down.every((x) => x.verdict === 'broken'));
  assert.equal(exitCodeFor(down), 1);
});
test('one page timing out does not escalate', () => {
  const ok = { verdict: 'ok', problems: [] };
  const out = escalateSiteDown([ok, ok, ok, { verdict: 'inconclusive', neterr: true, problems: ['t'] }]);
  assert.equal(exitCodeFor(out), 2);
});
test('a mix of 5xx outages and timeouts across all pages escalates', () => {
  const down = escalateSiteDown([{ verdict: 'broken', outage: true, problems: ['5xx'] }, { verdict: 'inconclusive', neterr: true, problems: ['t'] }, { verdict: 'broken', outage: true, problems: ['5xx'] }, { verdict: 'inconclusive', neterr: true, problems: ['t'] }]);
  assert.equal(exitCodeFor(down), 1);
});

test('a bot-challenge page served with HTTP 200 is inconclusive, not broken', () => {
  const r = j({ status: 200, titleText: 'Just a moment...', badgeCount: 0, textLength: 40 });
  assert.equal(r.verdict, 'inconclusive');
});
test('mixed 5xx and no-answer on every page escalates to a site-down break', () => {
  const mk = (i) => ({ label: `p${i}`, verdict: 'inconclusive', problems: ['x'], neterr: false, outage: true });
  const out = escalateSiteDown([1, 2, 3, 4].map(mk));
  assert.ok(out.every((r) => r.verdict === 'broken'));
});
