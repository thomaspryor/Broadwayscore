// LIVE-DATA-LANE: the page reader loads data/critic-registry.json (untracked core data), as critic-display-name.test.mjs does. Runs in check-corpus-drift.yml.
// BRO-9989: outlets that print the critic where the generic readers do not look. Markup copied from live pages, 2026-12-26.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { outletPageAuthor, pageReaderVersion, PAGE_READER_VERSIONS, RULES, ACCOUNTS } = require('../../scripts/lib/outlet-page-author.js');
const { readPageBylineForShow } = require('../../scripts/lib/page-byline-for-show.js');
const { orderCriticCandidates } = require('../../scripts/backfill-unknown-critics.js');
const { canonicalizeCritic } = require('../../scripts/lib/critic-canonicalization.js');
const { displayCriticName } = require('../../scripts/lib/critic-display-name.js');
const { guardianContentToResult, guardianBylineCritic } = require('../../scripts/lib/guardian-api-result.js');

const read = (outletId, html, url) => readPageBylineForShow({ html, text: '', url, outletId }).criticName;
const PAGES = [
  ['stagebuddy', 'Elyse Trevers', '<div class="authorbox"> <!-- *** Check for Bistro Awards ***-->  <h5>Written by: <a href="https://stagebuddy.com/author/elyset20">Elyse Trevers</a></h5></div>'],
  ['camdennewjournal', 'Julie Tomlin', '<p class="ArticlePublishInfo">Friday, 2nd June 2017 &mdash; By <a href="/author/julie-tomlin" title="x">Julie Tomlin</a></p><div class="Tile__dateAndAuthor">23rd December &mdash; By Richard Osley</div>'],
  ['westminsterextra', 'Lucy Popescu', '<p class="ArticlePublishInfo">Thursday, 23rd February 2023 &mdash; By <a href="/author/lucy-popescu">Lucy Popescu</a></p>'],
  ['third-coast-review', 'Doug Mose', '<li class="meta-author"><a class="ct-meta-element-author" href="/author/dougmose"><span>Doug<!-- --> <!-- -->Mose</span></a></li>'],
  ['a-younger-theatre', 'Franciska Éry', '<div id="cb-author-box" class="cb-post"><a href="https://www.ayoungertheatre.com/author/franciska-ery/"><span class="fn">Franciska Éry</span></a></div>'],
  ['monstagigz', 'Aline Mahrud', '<meta name="description" content="By Aline Mahrud WORTH A LOOK?: *** WHEN?: Saturday" /><span class="byline">by <span class="author vcard"><a class="url fn n" href="https://monstagigz.com/author/mrmonstagigz/">mrmonstagigz</a></span></span>'],
  ['frontmezzjunkies', 'Steven Ross', '<meta property="og:description" content="Off-Broadway Theatre Review: NYTW&#8217;s Merrily We Roll Along By Ross It was o" /><span class="byline"> <span class="author vcard"><a class="url fn n" href="https://frontmezzjunkies.com/author/stvnross/">ross</a></span></span>'],
  ['firstnightmagazine', 'Guillermo Nazara', '<script type="application/ld+json">{"@graph":[{"@type":"Article","author":{"@id":"https:\\/\\/firstnightmagazine.com\\/author\\/guillermonazarareverter\\/#person"}},{"@type":"Person","@id":"https:\\/\\/firstnightmagazine.com\\/author\\/guillermonazarareverter\\/#person","name":"guillermonazarareverter"}]}</script>'],
  // JSON-LD author name as a list, with a book-event teaser further down the page.
  ['boston-globe', 'Don Aucoin', '<script type="application/ld+json">{"@type":"NewsArticle","author":{"@type":"Person","name":["Don Aucoin"]}}</script><p>By Min Jin Lee</p>'],
  ['jonathan-baz', 'Jonathan Baz', '<div class="post hentry"><div class="post-body">Review</div><div class="post-footer"><span class="post-author">Posted by <span itemprop="name">Jonathan Baz</span></span></div></div>'],
];

test('the shared page reader names the critic at each outlet', () => {
  for (const [outlet, critic, html] of PAGES) assert.equal(read(outlet, html), critic, outlet);
  assert.deepEqual(new Set(PAGES.map((p) => p[0])), new Set(Object.keys(PAGE_READER_VERSIONS)), 'every versioned outlet has a page here');
  for (const o of [...Object.keys(RULES), ...Object.keys(ACCOUNTS)]) assert.ok(pageReaderVersion(o) > 0, `${o} needs a version, or its stamped reviews wait out the cooldown`);
});

test('a rule applies to its own outlet only, and a shared or unknown account names nobody', () => {
  for (const [, , html] of PAGES.slice(0, 8)) assert.equal(outletPageAuthor(html, { outletId: 'whatsonstage' }), undefined);
  assert.equal(outletPageAuthor(PAGES[3][2].replace('Doug<!-- --> <!-- -->Mose', 'Guest Author'), { outletId: 'third-coast-review' }), undefined);
  // Guests post under the same Front Mezz Junkies account, so the account alone must not credit its owner.
  for (const guest of ['Acton', 'Dennis W', 'Cheryl']) assert.equal(read('frontmezzjunkies', PAGES[6][2].replace('By Ross', `By ${guest}`)), null, guest);
  // A login that matches an object builtin is still an unknown account.
  assert.equal(outletPageAuthor(PAGES[7][2].replaceAll('guillermonazarareverter', 'constructor'), { outletId: 'firstnightmagazine' }), undefined);
  assert.equal(outletPageAuthor('', { outletId: 'stagebuddy' }), undefined);
  assert.equal(outletPageAuthor(PAGES[0][2], {}), undefined);
});

test('a rule never credits someone else named on the page', () => {
  const fm = (d) => outletPageAuthor(`<meta property="og:description" content="${d}" />`, { outletId: 'frontmezzjunkies' });
  for (const d of ['A revival directed by Ross Golan opens', 'By Ross Golan. A new musical', 'Book by Ross and others', 'By Acton. A new play by Ross Howard opens', 'By Cheryl The musical by Ross Golan is a delight', 'Direction by Ross Evans shines']) assert.equal(fm(d), null, d);
  for (const d of ['Heisenberg: Colliding Masterfully by Ross What else is there', 'Gutenberg! The Musical By Ross &#8220;Oh God', 'All My Sons By Ross It&#8217;s global', 'By Ross Sometimes, a show surprises', 'By Ross suddenly, the lights', 'Photo by Joan Marcus. A new play by Stephen Adly Guirgis by Ross Previews begin']) assert.equal(fm(d), 'Steven Ross', d);
  const box = '<div id="cb-author-box"></div><ol class="commentlist"><li><span class="fn">Random Commenter</span></li></ol>';
  assert.equal(outletPageAuthor(box, { outletId: 'a-younger-theatre' }), undefined);
  // A desk credit ends the read, or the Globe's book-event teaser is credited.
  assert.equal(read('boston-globe', PAGES[8][2].replace('Don Aucoin', 'Globe Staff')), null);
});

test('a malformed page cannot stall a rule', () => {
  const started = Date.now();
  for (const [o, tag] of [['camdennewjournal', '<p class="ArticlePublishInfo">x'], ['third-coast-review', '<a class="ct-meta-element-author" '], ['monstagigz', '<meta name="description" '], ['stagebuddy', '<div class="authorbox">'], ['a-younger-theatre', '<div id="cb-author-box">'], ['frontmezzjunkies', '<meta name="description" ']]) {
    outletPageAuthor(tag.repeat(4000), { outletId: o });
  }
  assert.ok(Date.now() - started < 4000, `${Date.now() - started} ms`);
});

test('a review stamped "no author" before the outlet had a rule is read again once', () => {
  const now = Date.parse('2026-12-26T00:00:00Z');
  const at = '2026-12-25T00:00:00Z';
  const row = (outletId, attempt) => ({ dir: 's', file: `${outletId}--unknown.json`, outletId, data: { outletId, criticBackfillAttempt: { at, ...attempt } } });
  const due = (r) => orderCriticCandidates([r], { now }).length === 1;
  assert.equal(due(row('stagebuddy', { result: 'no-author', textV: 4 })), true);
  assert.equal(due(row('stagebuddy', { result: 'no-author', textV: 4, pageV: 1 })), false);
  assert.equal(due(row('variety', { result: 'no-author', textV: 4 })), false);
  assert.equal(due(row('stagebuddy', { result: 'fetch-error' })), true, 'one day old');
  assert.equal(orderCriticCandidates([row('stagebuddy', { result: 'fetch-error' })], { now: Date.parse('2026-12-25T02:00:00Z') }).length, 0, 'a blocked page still cools down');
});

test('the Guardian API byline is carried, and only when it names one person', () => {
  const body = 'A long review. '.repeat(30);
  assert.equal(guardianContentToResult({ fields: { bodyText: body, byline: 'Arifa Akbar' } }).result.apiMeta.byline, 'Arifa Akbar');
  assert.equal(guardianContentToResult({ fields: { bodyText: body } }).result.apiMeta.byline, null);
  for (const b of ['Arifa Akbar and Chris Wiegand', 'Arifa Akbar, Chris Wiegand', 'Guardian staff', 'Guardian staff and agencies', '', null]) assert.equal(guardianBylineCritic(b), null, String(b));
});

test('stored login names and cut-off names show as the person', () => {
  for (const n of ['ross', 'Ross', 'Ross It', 'Ross Pop']) assert.equal(canonicalizeCritic('frontmezzjunkies', n).name, 'Steven Ross');
  assert.equal(displayCriticName('ross', 'frontmezzjunkies'), 'Steven Ross');
  assert.notEqual(displayCriticName('Ross', 'variety'), 'Steven Ross');
  assert.equal(displayCriticName('Gaurav Singh', 'gauravnijjer'), 'Gaurav Singh Nijjer');
  assert.equal(displayCriticName('guillermonazarareverter', 'firstnightmagazine'), 'Guillermo Nazara');
});
