import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { articlePath, articlesToCheck, recordOutcome, MAX_FAILS } = require('./nyt-older-pick-check.js');
const { checkArticles, judge, MAX_CONSECUTIVE_FAILS } = require('../check-older-nyt-picks.js');

const now = new Date('2027-01-01T12:00:00Z');
const A = 'https://www.nytimes.com/2009/04/16/theater/reviews/16norm.html';
const show = (...urls) => [{ showId: 's', reviews: urls.map(url => ({ outletId: 'nytimes', url })) }];
const page = (url, label = '', extra = '') => `<div><p class="x">${label}</p></div><div class="y"><h1 class="z" data-testid="headline">T</h1></div>${extra}<a href="${url}">`;
const box = (...flags) => `<script>{"reviewSummary":"","reviewItems":[${flags.map((f, i) => `{"overrideLabel":"Show \\"${i}\\" [x]","isCriticsPick":${f},"isbn13":undefined,"cast":[{"n":"a"}]}`).join(',')}],"z":[]}</script>`;

test('one article per path whatever the scheme, host or query; every stored form is kept', () => {
  const t2 = 'http://theater2.nytimes.com/2009/04/16/theater/reviews/16norm.html?ref=x';
  const { todo } = articlesToCheck({ shows: show(A, t2), pickUrls: [], now });
  assert.equal(todo.length, 1);
  assert.equal(todo[0].fetchUrl, A);
  assert.deepEqual(todo[0].stored, [A, 'http://theater2.nytimes.com/2009/04/16/theater/reviews/16norm.html']);
});

test('skips settled, given-up, excluded, flagged, fresh and undated reviews', () => {
  const key = articlePath(A);
  const left = (extra) => articlesToCheck({ shows: show(A), pickUrls: [], now, ...extra }).todo.length;
  assert.equal(left({}), 1);
  for (const verdict of ['no', 'silent', 'unclear', 'pick']) assert.equal(left({ ledger: { [key]: { verdict } } }), 0);
  assert.equal(left({ ledger: { [key]: { fails: MAX_FAILS - 1 } } }), 1);
  assert.equal(left({ ledger: { [key]: { fails: MAX_FAILS } } }), 0);
  assert.equal(left({ excluded: [A] }), 0);
  assert.equal(left({ now: new Date('2009-04-18T00:00:00Z') }), 0, 'the 3-day pass owns fresh reviews');
  assert.equal(left({ shows: [{ showId: 's', reviews: [{ outletId: 'nytimes', url: A, wrongShow: true }] }] }), 0);
  const undated = articlesToCheck({ shows: show('http://theater2.nytimes.com/mem/theater/treview.html?res=1'), pickUrls: [], now });
  assert.equal(undated.todo.length, 0);
  assert.equal(undated.uncheckable.length, 1);
});

test('a known pick missing from the list, or held under a second link, is put back', () => {
  const ledger = { [articlePath(A)]: { verdict: 'pick' } };
  assert.deepEqual(articlesToCheck({ shows: show(A), pickUrls: [], ledger, now }).restore, [A]);
  const http = A.replace('https', 'http');
  assert.deepEqual(articlesToCheck({ shows: show(A, http), pickUrls: [A], now }).restore, [http]);
  assert.deepEqual(articlesToCheck({ shows: show(A), pickUrls: [], ledger, excluded: [A], now }).restore, []);
});

test('a failed read adds to the tries; a verdict replaces them', () => {
  const l1 = recordOutcome({}, 'k', null, now);
  const l2 = recordOutcome(l1, 'k', null, now);
  assert.equal(l2.k.fails, 2);
  assert.deepEqual(recordOutcome(l2, 'k', 'no', now).k, { verdict: 'no', at: '2027-01-01' });
});

test('judge: every layout NYT has used for the label is a pick', () => {
  assert.equal(judge(page(A, 'Critic’s Pick'), A), 'pick');
  assert.equal(judge(page(A, 'critic’s pick'), A), 'pick', 'Jagged Little Pill 2019');
  assert.equal(judge(`<p class="a">Critic’s Pick</p><div class="b"><h1 data-testid="headline">T</h1></div>${A}`, A), 'pick', 'Hadestown 2019');
  assert.equal(judge(page(A, 'Theater Review', box(true)), A), 'pick', 'Next to Normal 2009');
});

test('judge: a page that is not proof is never settled as a pick or a plain no', () => {
  assert.equal(judge(page(A, '', box(false)), A), 'no');
  assert.equal(judge(page(A, 'Theater Review'), A), 'silent', 'The Book of Mormon 2011 was a pick and its page says nothing');
  assert.equal(judge(page(A, '', box(true, false)), A), 'unclear', 'a roundup with one pick');
  assert.equal(judge(page(A, '', box(false) + '<p>Critic&#x27;s Pick</p>'), A), 'unclear');
  assert.equal(judge('<html>Please verify you are human</html>', A), null);
});

test('judge: an article NYT renamed is read through its redirect; another day is not it', () => {
  const old = 'https://www.nytimes.com/2015/04/08/theater/review-hand-of-god.html';
  const at = (own) => `<link data-rh="true" rel="canonical" href="https://www.nytimes.com${own}"/>` + page('x', '', box(true));
  assert.equal(judge(at('/2015/04/08/theater/review-hand-to-god.html'), old), 'pick');
  assert.equal(judge(at('/2015/04/09/theater/review-other.html'), old), null);
  assert.equal(judge(at('/'), old), null);
});

const articles = (n) => Array.from({ length: n }, (_, i) => ({ key: `/k${i}`, fetchUrl: `https://www.nytimes.com/2010/01/01/theater/a${i}.html` }));
const run = async (todo, read) => {
  const seen = [];
  const counts = await checkArticles({ todo, read, gapMs: 0, canary: 'https://www.nytimes.com/2022/11/10/theater/ok.html', onOutcome: (a, v) => seen.push([a.key, v]) });
  return { counts, seen };
};

test('a block stops the run and is not held against the links', async () => {
  const { counts, seen } = await run(articles(20), async () => 'blocked');
  assert.equal(counts.blocked, true);
  assert.equal(counts.failed, MAX_CONSECUTIVE_FAILS);
  assert.deepEqual(seen, []);
});

test('a block on a short daily run is not held against the links either', async () => {
  const { counts, seen } = await run(articles(2), async () => 'blocked');
  assert.equal(counts.blocked, true);
  assert.deepEqual(seen, []);
  const dead = await run(articles(2), async (u) => (u.endsWith('/ok.html') ? page(u) : 'gone'));
  assert.deepEqual([dead.counts.blocked, dead.seen.length], [false, 2]);
});

test('judge: a show with no flag beside a pick keeps a roundup from being a pick', () => {
  const mixed = box(true, false).replace('"isCriticsPick":false', '"isCriticsPick":null');
  assert.match(mixed, /null/);
  assert.equal(judge(page(A, '', mixed), A), 'unclear');
});

test('a cluster of dead links is counted and does not stop the run', async () => {
  const todo = articles(MAX_CONSECUTIVE_FAILS + 1);
  const last = todo[MAX_CONSECUTIVE_FAILS].fetchUrl;
  const { counts, seen } = await run(todo, async (u) => (u === last || u.endsWith('/ok.html') ? page(u) : 'gone'));
  assert.equal(counts.blocked, false);
  assert.equal(counts.silent, 1);
  assert.equal(seen.filter(([, v]) => v === null).length, MAX_CONSECUTIVE_FAILS);
});

test('the session cap stops the run without counting a failure', async () => {
  const { counts, seen } = await run(articles(3), async () => { throw Object.assign(new Error('cap'), { bbNoSession: true }); });
  assert.deepEqual([counts.blocked, counts.failed, seen.length], [true, 0, 0]);
});
