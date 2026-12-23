// BRO-9828: Show Score critics, outlets and links were collected into page-wide lists and paired by position, so one
// joint review (two critics) or one logo with no label gave every later review the wrong critic. King Kong 2018,
// page 8: Limelight's review was saved under Phindie's critic and WAMC's under Limelight's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { extractShowScoreCriticTiles } = require('./show-score-discover.js');
const { extractShowScoreReviews, fetchShowScorePaginatedReviews, showScoreTileOutlet } = require('../gather-reviews.js');
const { extractShowScoreReviews: extractExcerpts } = require('../merge-aggregator-excerpts.js');
const scriptsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const tile = ({ outlet, critics, url, excerpt = 'Good fun.' }) => `<div class='review-tile-v2 -critic' id='critic_review_1'>
<div class='review-tile-v2__header'><img data-src="https://x.cloudfront.net/a.png" class="img-responsive"${outlet ? ` alt="${outlet}"` : ''} src="https://www.show-score.com/assets/common/white-pixel-4d.gif" />
<div class='review-tile-v2__date'>
November 8th, 2018
</div>
<div class='review-tile-v2__authors'>
${critics.map((c) => `<a class="-black" target="_blank" rel="noopener" href="/member/${c.toLowerCase().replace(/\W+/g, '-')}">${c}</a>`).join(',\n')}
</div></div>
<div class='review-tile-v2__body'><p>&quot;${excerpt}&quot; <a target="_blank" href="${url}">Read more</a></p></div></div>`;

const PAGE = [
  tile({ outlet: 'On Stage Blog', critics: ['Tim Leininger', 'Tara Kennedy'], url: 'https://www.onstageblog.com/reviews/king-kong' }),
  tile({ critics: ['Kathryn Osenlund'], url: 'http://phindie.com/18680-king-kong-broadway/' }),
  tile({ outlet: 'Limelight Magazine (AU)', critics: ['Clive Paget'], url: 'https://www.limelightmagazine.com.au/reviews/king-kong/' }),
  tile({ critics: [], url: 'https://slate.com/culture/2018/11/king-kong-review.html' }),
  tile({ outlet: 'JK&#39;s Theatre Scene', critics: ['Jeff Kyler'], url: 'https://jkstheatrescene.blogspot.com/2018/11/review-king-kong.html', excerpt: 'It lights up the stage.' }),
].join('\n');
const EXPECTED = [['onstageblog', 'Tim Leininger'], ['phindie', 'Kathryn Osenlund'], ['limelightmagazine', 'Clive Paget'], ['slate', null], ['jkstheatrescene', 'Jeff Kyler']];

test('every tile keeps its own critic and outlet past a joint review, a missing critic and a missing logo label', () => {
  const tiles = extractShowScoreCriticTiles(PAGE);
  assert.deepEqual(tiles.map((t) => t.critic), EXPECTED.map((e) => e[1]));
  tiles.forEach((t, i) => assert.ok(t.url.includes(EXPECTED[i][0])));
  assert.deepEqual(tiles.map((t) => t.outlet), ['On Stage Blog', null, 'Limelight Magazine (AU)', null, "JK's Theatre Scene"]);
  assert.equal(showScoreTileOutlet(tiles[1]).outletId, 'phindie');
  assert.equal(showScoreTileOutlet(tiles[3]).outletId, 'slate');
});

test('first-page extraction uses the tile, not the text around the link', () => {
  const reviews = extractShowScoreReviews(PAGE, 'king-kong-2018', 'King Kong');
  assert.deepEqual(reviews.map((r) => r.criticName), EXPECTED.map((e) => e[1] || 'Unknown'));
  assert.ok(!reviews.some((r) => r.outletId === 'thestage'), '"the stage" in an excerpt is not the outlet The Stage');
  assert.ok(reviews.every((r) => r.publishDate === '2018-11-08'));
});

test('an unlabelled logo on the last tile does not borrow an image from the rest of the page', () => {
  const [t] = extractShowScoreCriticTiles(`${tile({ critics: ['Clive Paget'], url: 'https://www.limelightmagazine.com.au/k' })}<footer><img alt="Hamilton" src="h.png"></footer>`);
  assert.equal(t.outlet, null);
});

test('one link listed twice is one review, and a page of unusable tiles does not end pagination', async () => {
  const t = tile({ outlet: 'WAMC', critics: ['Bob Goepfert'], url: 'https://www.wamc.org/arts/zzz' });
  assert.equal(extractShowScoreReviews(t + t, 'king-kong-2018', 'King Kong').length, 1);
  const https = require('node:https');
  const realGet = https.get;
  const pages = { 2: "<div class='review-tile-v2 -critic'>no link</div>", 3: tile({ outlet: 'WAMC', critics: ['Bob Goepfert'], url: 'https://www.wamc.org/king-kong' }), 4: ' ' };
  https.get = (u, opts, cb) => {
    cb(Object.assign(Readable.from([JSON.stringify({ html: pages[new URL(u).searchParams.get('page')], pad: 'x'.repeat(2000) })]), { statusCode: 200, headers: {} }));
    return { on() {}, destroy() {} };
  };
  try {
    const first = "<div class='js-show-page-v2__critic-reviews' data-next-page-path='/shows/king-kong/paginate_critic_reviews' data-total-count='24'></div>";
    const got = await fetchShowScorePaginatedReviews('https://www.show-score.com/broadway-shows/king-kong', first, 'king-kong-2018', 'King Kong');
    assert.deepEqual(got.map((r) => r.criticName), ['Bob Goepfert']);
  } finally { https.get = realGet; }
});

test('a Google-wrapped Read more link still takes its own tile', () => {
  const [r] = extractShowScoreReviews(tile({ outlet: 'Exeunt', critics: ['Ana Lee'], url: 'https://www.google.com/url?q=https://exeuntnyc.com/reviews/review-king-kong/&amp;sa=D' }), 'king-kong-2018', 'King Kong');
  assert.equal(r.criticName, 'Ana Lee');
  assert.equal(r.url, 'https://exeuntnyc.com/reviews/review-king-kong/');
});

test('an excerpt goes to its own critic, never the previous tile that has no critic', () => {
  const long = 'A long enough quotation from the review itself to be kept as an excerpt.';
  const html = [
    tile({ outlet: 'Slate', critics: [], url: 'https://slate.com/a' }),
    tile({ outlet: 'WAMC', critics: ['Bob Goepfert'], url: 'https://www.wamc.org/b', excerpt: long }),
  ].join('\n');
  assert.deepEqual(extractExcerpts(html, 'x').map((r) => [r.outletId, r.criticName, r.excerpt]), [['wamc', 'Bob Goepfert', long]]);
});

test('no script collects Show Score critics into a page-wide list again', () => {
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|mjs|cjs|ts)$/.test(e.name) && !/\.test\./.test(e.name)
        && /\\\/member\\\/[^\n]*\/[a-z]*g[a-z]*\b/.test(fs.readFileSync(p, 'utf8'))) offenders.push(path.relative(scriptsDir, p));
    }
  };
  walk(scriptsDir);
  assert.deepEqual(offenders, [], 'read critics per tile with extractShowScoreCriticTiles (show-score-discover.js)');
});
