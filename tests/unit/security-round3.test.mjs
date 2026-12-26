// Guards for the December 2026 security review, round 3 (BRO-9877).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';

const require = createRequire(import.meta.url);
const { isTopCriticReview, computeCriticScore } = require('../../scripts/lib/compute-critic-score.js');
const { emailableLink, rejectEmailText, alreadyListedEmailText } = require('../../scripts/lib/submission-decision.js');
const { stubIdMatchesProduction, takeFairly } = require('../../scripts/lib/stub-drain-guards.js');
const { productionToDiaryEntry } = require('../../scripts/lib/mezzanine-classify.js');
const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');

test('a famous byline earns top weight only at a publication we know', () => {
  const reg = { vulture: { tier: 1 }, nytimes: { tier: 1 } };
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw', outletId: 'vulture' }, reg), true);
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw', outletId: 'made-up-site' }, reg), false);
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw', outletId: 'constructor' }, reg), false);
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw' }, reg), false);
  assert.equal(isTopCriticReview({ criticName: 'Nobody Known', outletId: 'vulture' }, reg), false);
  // The rebuild registers a new site by itself: that is not our say-so.
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw', outletId: 'new-site' }, { ...reg, 'new-site': { tier: 3, autoRegistered: true } }), false);
  assert.match(read('scripts/rebuild-all-reviews.js'), /const candidateEntry = \{[^}]*autoRegistered: true/);
  assert.match(read('scripts/generate-mobile-show-details.js'), /isTopCriticReview\(r, outletRegistry\)/);
  // No registry loaded: nothing to check against, the byline decides as before.
  assert.equal(isTopCriticReview({ criticName: 'Helen Shaw', outletId: 'made-up-site' }, {}), true);
});

test('a made-up site with a famous byline cannot move a score like a top outlet', () => {
  const reg = { vulture: { tier: 1 }, variety: { tier: 1 }, nytimes: { tier: 1 }, deadline: { tier: 2 }, nypost: { tier: 2 } };
  const r = (outletId, criticName, assignedScore) => ({ outletId, criticName, assignedScore });
  const base = [r('vulture', 'A', 80), r('variety', 'B', 80), r('nytimes', 'C', 80), r('deadline', 'D', 80), r('nypost', 'E', 80)];
  const fake = computeCriticScore([...base, r('made-up-site', 'Helen Shaw', 10)], reg, 'broadway');
  const plain = computeCriticScore([...base, r('made-up-site', 'Nobody Known', 10)], reg, 'broadway');
  assert.equal(fake.s, plain.s);
  assert.equal(fake.t1, plain.t1);
});

test('our emails carry a submitted link only when it is a publication we know', () => {
  assert.equal(emailableLink('https://www.nytimes.com/2026/01/01/theater/x.html'), 'https://www.nytimes.com/2026/01/01/theater/x.html');
  for (const url of ['https://evil.example/login', 'https://nytimes.com.evil.example/x', 'https://nytimes.com@evil.example/x',
    'https://www.nytimes.com:8443/x', 'javascript:alert(1)', 'https://anyone.substack.com/p/x', 'https://x.com/a', 'nonsense', '', undefined]) {
    assert.equal(emailableLink(url), '', String(url));
  }
  for (const text of [rejectEmailText('untracked-outlet', 'https://evil.example/login'), alreadyListedEmailText('https://evil.example/login', '')]) {
    assert.doesNotMatch(text, /evil\.example/);
    assert.match(text, /^Thanks for sending me (a|this) review\.\s/);
  }
  assert.match(rejectEmailText('other', 'https://www.nytimes.com/x'), /https:\/\/www\.nytimes\.com\/x/);
});

test('an added show goes into the catalogue only under the id our code gives its production', () => {
  const entry = productionToDiaryEntry({ objectId: 'Ab12', show: { name: 'Operation Mincemeat' }, theater: { location: 'london' } });
  assert.equal(stubIdMatchesProduction({ id: 'operation-mincemeat-west-end-mzAb12' }, entry), true);
  assert.equal(stubIdMatchesProduction({ id: 'free-tickets-here-west-end-mzAb12' }, entry), false);
  const src = read('scripts/resolve-unmatched-imports.js');
  assert.ok(src.indexOf('stubIdMatchesProduction(row, entry)') < src.indexOf('entry.id = row.id'), 'checked before the id is used');
});

test('one account cannot fill the nightly batch', () => {
  const rows = [...Array.from({ length: 50 }, (_, i) => ({ u: 'a', i })), { u: 'b', i: 0 }, { u: 'c', i: 0 }];
  const got = takeFairly(rows, 'u', 5);
  assert.deepEqual(got.map((r) => r.u), ['a', 'b', 'c', 'a', 'a']);
  assert.deepEqual(got.filter((r) => r.u === 'a').map((r) => r.i), [0, 1, 2]);
  assert.equal(takeFairly(rows, 'u', 500).length, rows.length);
  assert.deepEqual(takeFairly([], 'u', 5), []);
});

test('the whole queue is read, page by page', async () => {
  const { selectAllRows } = require('../../scripts/lib/supabase-service-rest.js');
  const all = Array.from({ length: 25 }, (_, i) => i);
  const asked = [];
  const select = async (_t, q) => {
    asked.push(q);
    const n = Object.fromEntries(new URLSearchParams(q));
    return all.slice(+n.offset, +n.offset + +n.limit);
  };
  assert.deepEqual(await selectAllRows('x', 'order=id.asc', { pageSize: 10, select }), all);
  assert.equal(asked.length, 3);
});

test('the public route that started workflow runs is gone, and so is the call to it', () => {
  assert.equal(existsSync(new URL('../../src/app/api/money-welcome-wake/route.ts', import.meta.url)), false);
  assert.doesNotMatch(read('src/lib/money-gate.ts'), /money-welcome-wake/);
});

test('the unsubscribe route calls its database function with the service key', () => {
  const src = read('src/app/api/unsubscribe/route.ts');
  const fn = src.slice(src.indexOf('async function unsubscribeMoney'), src.indexOf('async function unsubscribeMoney') + 700);
  assert.match(fn, /SUPABASE_SERVICE_ROLE_KEY/);
  assert.doesNotMatch(fn, /ANON_KEY/);
});

test('deleting an account keeps the last day of paid calls in the site-wide count', () => {
  const src = read('supabase/functions/delete-account/handler.mjs');
  const patch = src.indexOf("method: 'PATCH',\n      headers: { ...auth, Prefer: 'return=minimal' },\n      body: JSON.stringify({ user_id: '00000000");
  assert.ok(patch > 0 && patch < src.indexOf("'theatr_screenshot_log', 'user_id', userId"), 'recent rows are moved off the account before the delete');
});
