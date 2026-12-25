// RULE21 / BRO-9903: first-pass misses must have a feed strategy, with production confirmation.
// Public URL/title/venue fixtures from opening-grades.json and the already-held review records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
process.on('exit', require('../../scripts/lib/shows-json-fixture.js').useShowsFixture([]));
const poller = require('../../scripts/outlet-listing-poller.js');
const { windowStrategyFor } = require('../../scripts/lib/outlet-opening-window.js');
const { decideFiling } = require('../../scripts/lib/outlet-item-filing.js');
const { itemReadsAsReview } = require('../../scripts/lib/outlet-listing-helpers.js');
const { loadLedger, hostOf, ledgerProblems } = require('../../scripts/lib/outlet-feed-backfill.js');

const MISSES = [
  ["bachtrack","Iphigenie en Tauride - English National Opera","London Coliseum","https://bachtrack.com/review-iphigenie-en-tauride-turner-bates-rice-imbrailo-english-national-opera-november-2026"],
  ["cineramafilm","Nero","Southwark Playhouse","https://cineramafilm.com/2026/11/08/nero-review/"],
  ["the-morning-star","Dogstar","Hampstead Theatre","https://morningstaronline.co.uk/article/dogstar-ice-bound-existentialism"],
  ["theatre-news","Relative Motion","Southwark Playhouse","https://www.theatre-news.com/review/UK/6726/Theatre/Relative-Motion-Southwark-Playhouse"],
  ["cineramafilm","A Homo Alone 2: Yikes, We Did It Again!","The Other Palace - Studio","https://cineramafilm.com/2026/11/22/homo-alone-2-yikes-we-did-it-again-review/"],
  ["operationlivetheatre","Are You Even Indian?","Riverside Studios","https://www.operationlivetheatre.com/post/are-you-even-indian"],
  ["jolienstheatrediary","Pride - Bridge Theatre","Bridge Theatre","https://www.jolienstheatrediary.com/reviews/review-pride-bridge-theatre"],
  ["theatre-news","Adriana Mater - English National Opera","London Coliseum","https://www.theatre-news.com/review/UK/6745/Theatre/Adriana-Mater-English-National-Opera"],
  ["closeupculture","Fly, You Fools!","Southwark Playhouse","https://closeupculture.com/2026/11/28/fly-you-fools-theatre-review/"],
  ["the-morning-star","The Silence And The Noise","Park Theatre","https://morningstaronline.co.uk/article/silence-and-noise-tender-love-tough-lives"],
  ["chortle","Fourteen Again","Menier Chocolate Factory","https://www.chortle.co.uk/review/2026/12/03/62175/fourteen_again"],
  ["operationlivetheatre","Global Majority","Bush Theatre","https://www.operationlivetheatre.com/post/global-majority"],
  ["closeupculture","The Little Match Girl","Wilton's Music Hall","https://closeupculture.com/2026/12/07/the-little-match-girl-theatre-review"],
  ["liftedleg","The Little Match Girl","Wilton's Music Hall","https://www.liftedleg.com/2026/12/ballo-arthur-pita-the-little-match-girl-review"],
  ["bachtrack","Matthew Bourne's Cinderella","Sadler's Wells","https://bachtrack.com/review-cinderella-matthew-bourne-new-adventures-first-cast-sadlers-wells-london-december-2026"],
  ["liftedleg","Matthew Bourne's Cinderella","Sadler's Wells","https://www.liftedleg.com/2026/12/matthew-bournes-new-adventures-cinderella-2026-review"],
  ["chortle","Bill Bailey: Vaudevillean","Theatre Royal Haymarket","https://www.chortle.co.uk/review/2026/12/18/62251/bill_bailey%3A_vaudevillean"],
  ["jolienstheatrediary","Private Jones","Southwark Playhouse","https://www.jolienstheatrediary.com/reviews/review-private-jones-southwark-playhouse-elephant"],
];
const FEEDS = {
  bachtrack: 'https://bachtrack.com/rss.xml',
  cineramafilm: 'https://cineramafilm.com/category/theatre-arts/theatre-reviews/feed/',
  jolienstheatrediary: 'https://www.jolienstheatrediary.com/reviews?format=rss',
  liftedleg: 'https://www.liftedleg.com/feed.rss',
  'the-morning-star': 'https://morningstaronline.co.uk/rss.xml',
  chortle: 'https://www.chortle.co.uk/rss/',
  'theatre-news': 'https://www.theatre-news.com/rss/UK/reviews/All',
  closeupculture: 'https://closeupculture.com/feed/',
  operationlivetheatre: 'https://www.operationlivetheatre.com/blog-feed.xml',
};

for (const [outletId, url] of Object.entries(FEEDS)) {
  test(outletId + ': opening-window runs select the review feed and require page confirmation', () => {
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.equal(windowStrategyFor(outletId, poller.OUTLET_STRATEGY_CONFIG, poller.WP_API_CONFIG), 'rss');
    assert.equal(cfg.url, url);
    assert.equal(cfg.pageConfirmAll, true);
    assert.equal(cfg.titleLedReviews, true, 'production confirmation alone does not reject announcements');
    assert.ok(cfg.urlFilter instanceof RegExp);
    assert.ok(!cfg.reviewsOnly, 'mixed feeds are not review-only listings');
  });

  test(outletId + ': the feed has an honest historical replay ledger entry', () => {
    const row = loadLedger()[outletId + '|' + hostOf(url)];
    assert.ok(row, 'record the historical replay, including unresolved live backfills');
    assert.notEqual(row.via, 'baseline');
    assert.match(row.note, /BRO-9903/);
    assert.match(row.note, /replay/i);
    assert.deepEqual(ledgerProblems({ [outletId]: poller.OUTLET_STRATEGY_CONFIG[outletId] }, { [outletId + '|' + hostOf(url)]: row }), { missing: [], malformed: [] });
  });

  test(outletId + ': even a title match cannot file without a confirmed production', async () => {
    const cases = MISSES.filter(r => r[0] === outletId);
    const [, title, venue, articleUrl] = outletId === 'bachtrack' ? cases.at(-1) : cases[0];
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg);
    const show = { id: 'fixture-production', title, venue, status: 'open', category: 'off-west-end', openingDate: '2026-12-01' };
    // Synthetic headline/page to isolate confirmation; historical URL recall is checked separately below.
    const item = { url: articleUrl, headline: 'Review: ' + title, publishDate: '2026-12-02' };
    const ctx = { outletId, outletCfg: cfg, feedPool: [show], liveShows: [show], allShows: [show], log: () => {} };
    let checked = 0;
    const refused = await decideFiling(item, { ...ctx, confirm: async () => { checked++; return []; } });
    assert.deepEqual(refused.matchedShows, []);
    assert.equal(checked, 1, 'the real filing decision must ask for confirmation');
    const accepted = await decideFiling(item, { ...ctx, confirm: (url, candidates, opts) => poller.confirmOnPage(url, candidates,
      { fetched: 0, confirmed: 0, unconfirmed: 0, overBudget: 0, failed: 0 },
      { ...opts, fetcher: async () => '<h1>' + title + '</h1><p>A review at ' + venue + '.</p>' }) });
    assert.deepEqual(accepted.matchedShows.map(s => s.id), [show.id]);
  });
}

test('mixed news and arts feeds reject announcements even when the production is named', async () => {
  for (const outletId of ['the-morning-star', 'closeupculture', 'operationlivetheatre']) {
    const [, title, venue, articleUrl] = MISSES.find(r => r[0] === outletId);
    const url = new URL(articleUrl);
    url.pathname = url.pathname.replace(/[^/]+\/?$/, 'show-announces-new-cast');
    const show = { id: 'fixture-production', title, venue, status: 'open', openingDate: '2026-12-01' };
    const item = { url: url.href, headline: title + ' announces new cast at ' + venue, publishDate: '2026-12-02' };
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg);
    assert.equal(poller.applyRssFilters([item], cfg).length, 1, 'article-shaped news reaches the filing decision');
    const news = await decideFiling(item, {
      outletId, outletCfg: cfg, feedPool: [show], liveShows: [show], allShows: [show], log: () => {},
      confirm: async () => { assert.fail(outletId + ': an announcement must not reach production confirmation'); },
    });
    assert.deepEqual(news.matchedShows, []);
  }
});

for (const [outletId, title, , url] of MISSES) {
  test(outletId + ': keeps the past miss ' + title, () => {
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg, 'SERP-only outlets are skipped before matching');
    assert.equal(poller.applyRssFilters([{ url, headline: '' }], cfg).length, 1);
  });
}

const NOISE = [
  ['bachtrack', 'https://bachtrack.com/interview-cinderella-cast'],
  ['cineramafilm', 'https://cineramafilm.com/category/theatre-arts/'],
  ['jolienstheatrediary', 'https://www.jolienstheatrediary.com/news/cinderella-cast'],
  ['liftedleg', 'https://www.liftedleg.com/about'],
  ['the-morning-star', 'https://morningstaronline.co.uk/features'],
  ['chortle', 'https://www.chortle.co.uk/news/2026/12/24/62283/russell_brands_company_set_to_be_shut_down?rss'],
  ['theatre-news', 'https://www.theatre-news.com/review/UK/6776/Interview/Jeremy-Kushnier'],
  ['theatre-news', 'https://www.theatre-news.com/review/UK/6778/Theatre/Top-28-Theatre-Shows-of-2026'],
  ['closeupculture', 'https://closeupculture.com/2026/12/24/100-films-that-changed-cinema-forever/'],
  ['closeupculture', 'https://closeupculture.com/2026/12/24/25-london-theatre-shows-we-cant-wait-to-see-in-2027/'],
  ['closeupculture', 'https://closeupculture.com/2026/12/20/private-jones-film-review/'],
  ['operationlivetheatre', 'https://www.operationlivetheatre.com/about'],
];
test('mixed feeds exclude non-article links, interviews, film articles and show roundups', () => {
  for (const [outletId, url] of NOISE) {
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg);
    assert.equal(poller.applyRssFilters([{ url, headline: '' }], cfg).length, 0, outletId + ': ' + url);
  }
});

test('unlabelled stage reviews survive the all-arts URL filters', () => {
  for (const [outletId, url] of [
    ['bachtrack', 'https://bachtrack.com/de_DE/review-samson-dalila-hilley-akhmetshina-metropolitan-opera-new-york-november-2026'],
    ['cineramafilm', 'https://cineramafilm.com/2026/10/12/franz-and-marie/'],
    ['closeupculture', 'https://closeupculture.com/2026/12/12/matthew-bournes-cinderella-a-wartime-fairytale-that-continues-to-bring-the-magic-30-years-on/'],
  ]) {
    const cfg = poller.OUTLET_STRATEGY_CONFIG[outletId];
    assert.ok(cfg);
    assert.equal(poller.applyRssFilters([{ url, headline: '' }], cfg).length, 1);
  }
});

test('Morning Star editorial headlines from the stored articles still read as reviews', () => {
  const headlines = ['Dogstar: ice-bound in existentialism', 'The Silence and the Noise: tender love for tough lives'];
  const misses = MISSES.filter(r => r[0] === 'the-morning-star');
  for (const [index, [, title, , url]] of misses.entries()) {
    assert.equal(itemReadsAsReview({ url, headline: headlines[index] }, { title }), true);
  }
});
