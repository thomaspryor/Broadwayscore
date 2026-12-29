import { test } from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { ticketTableShow, boxOfficeTableRow } from '../../src/lib/ticket-table-show.ts';
import { lotteryOwner, lotteryPrice, openLotteryPrice, rushHeading, rushPlace, rushSellers } from '../../src/lib/rush-sellers.ts';

const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const identity = { id: 'play-2026', slug: 'play', title: 'A “Play” & Co.', status: 'previews' };
const officialUrl = 'https://example.org/play';
const venue = 'Example Theatre';
const score = { score: 84, reviewCount: 30 };
const full = Object.freeze({
  ...identity, officialUrl, venue, synopsis: 'private test marker',
  criticScore: Object.freeze({ ...score, reviews: [{ unused: true }], breakdown: {} }),
  images: { thumbnail: 'thumb', poster: 'poster', hero: 'hero', cast: ['unused'] },
});

test('preserves click identity, scores and only the link fallbacks each table uses', () => {
  const core = { ...identity, thumbnail: 'thumb', criticScore: score };
  for (const [kind, wanted] of [
    ['lottery', core],
    ['rush', { ...core, officialUrl }],
    ['standing-room', { ...core, officialUrl, venue }],
  ]) {
    const actual = ticketTableShow(full, kind);
    assert.deepEqual(actual, wanted);
    assert.notEqual(actual.criticScore, full.criticScore);
  }
  assert.equal(full.criticScore.reviews.length, 1);
});

test('ticket rows carry one square thumbnail with a poster fallback, never the gallery', () => {
  for (const kind of ['lottery', 'rush', 'standing-room']) {
    for (const [images, expected] of [
      [full.images, 'thumb'], [{ poster: 'p' }, 'p'], [{ thumbnail: '', poster: 'p' }, 'p'],
      [undefined, undefined], [null, undefined], [{ hero: 'banner' }, undefined],
    ]) {
      const row = ticketTableShow({ ...full, images }, kind);
      assert.equal(row.thumbnail, expected);
      assert.equal('images' in row, false);
      assert.ok(!JSON.stringify(row).includes('unused'));
    }
  }
});

test('does not conflate absent scores, pending scores and zeroes', () => {
  for (const criticScore of [null, undefined, { score: null, reviewCount: 0 }, { score: 0, reviewCount: 2 }]) {
    assert.deepEqual(ticketTableShow({ ...identity, criticScore }, 'standing-room'), {
      ...identity, criticScore, officialUrl: undefined, venue: undefined,
    });
  }
});

test('never reads extra fields, even when the server adds more details', () => {
  const fail = () => assert.fail('read unused field');
  const criticScore = { ...score, get reviews() { return fail(); } };
  const show = { ...identity, criticScore, get newData() { return fail(); }, get venue() { return fail(); } };
  assert.deepEqual(ticketTableShow(show, 'rush'), { ...identity, criticScore: score, officialUrl: undefined });
  assert.deepEqual(ticketTableShow({ ...identity, criticScore, get officialUrl() { return fail(); } }, 'lottery'),
    { ...identity, criticScore: score });
});

test('box office preserves each image fallback and passes the same gross data through', () => {
  const { slug, title, status } = identity;
  for (const images of [undefined, null, {}, { poster: 'p' }, { thumbnail: 't' }, { hero: 'h' }, full.images]) {
    for (const grosses of [null, undefined, { thisWeek: { gross: 0 }, allTime: { gross: 12345 } }]) {
      const row = boxOfficeTableRow({ show: { ...full, images }, grosses });
      assert.equal(row.grosses, grosses);
      assert.deepEqual(row.show, { slug, title, status, images: images && {
        poster: images.poster, thumbnail: images.thumbnail, hero: images.hero,
      } });
      if (images) assert.notEqual(row.show.images, images);
    }
  }
});

test('a bigger review collection changes neither the ticket payload nor the box office row', () => {
  const large = { ...full, criticScore: { ...score, reviews: Array(1000).fill('marker') } };
  for (const project of [
    show => ticketTableShow(show, 'lottery'), show => ticketTableShow(show, 'rush'),
    show => ticketTableShow(show, 'standing-room'), show => boxOfficeTableRow({ show }),
  ]) {
    const json = JSON.stringify(project(large));
    assert.equal(json, JSON.stringify(project(full)));
    assert.doesNotMatch(json, /marker|"(reviews|breakdown|synopsis)":/);
    assert.ok(Buffer.byteLength(json) < Buffer.byteLength(JSON.stringify(large)) / 20);
  }
});

// Exercise the real renderers, including callers that have not opted in.
function setupTableRender(t) {
  const React = require('react');
  const prev = globalThis.React;
  globalThis.React = React;
  t.after(() => { globalThis.React = prev; });
  const { renderToStaticMarkup } = require('react-dom/server');
  const { JSDOM } = require('jsdom');
  return (component, props) => {
    const html = renderToStaticMarkup(React.createElement(component, props));
    return JSDOM.fragment(html).querySelector('table');
  };
}

test('all ticket types keep a separate disclosure beside the linked thumbnail, title and subtitle', t => {
  const table = setupTableRender(t);
  const { LotteryTable, StandingRoomTable, RushTable } = require('../../src/components/SortableLotteryRushTables.tsx');
  for (const [component, kind, details, subtitle] of [
    [LotteryTable, 'lottery', { lotteryData: { lottery: { price: 10, platform: 'Example App' } } }, 'Example App'],
    [StandingRoomTable, 'standing-room', { sroData: { standingRoom: { price: 20 } } }, venue],
    [RushTable, 'rush', { rushData: { rush: { price: 30 } } }, 'Box Office'],
  ]) {
    const show = ticketTableShow(full, kind);
    const row = table(component, { data: [{ show, ...details }], market: 'west-end' }).querySelector('tbody tr');
    const link = row.querySelector('a[href="/show/play"]');
    assert.equal(link.querySelector('img').getAttribute('src'), 'thumb');
    assert.ok(link.textContent.includes(full.title));
    assert.ok(link.textContent.includes(subtitle));
    const toggle = link.nextElementSibling;
    assert.equal(toggle.tagName, 'BUTTON');
    assert.equal(toggle.getAttribute('type'), 'button');
    assert.ok(toggle.getAttribute('aria-label').includes(full.title));
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    assert.ok(row.nextElementSibling.hidden);
    assert.ok(row.nextElementSibling.id);
    assert.equal(toggle.getAttribute('aria-controls'), row.nextElementSibling.id);
    assert.equal(row.hasAttribute('tabindex'), false);
    assert.ok(toggle.querySelector('svg'));
    assert.match(row.cells[2].textContent, /£/);
    const missing = table(component, { data: [{ show: { ...show, thumbnail: undefined }, ...details }] });
    assert.ok(missing.querySelector('tbody tr a .poster-placeholder'));
  }
});

test('only standard compact Box Office tables get the square option and keep their desktop art', t => {
  const render = setupTableRender(t);
  const { ThisWeekTable, AllTimeTable } = require('../../src/components/SortableBoxOfficeTable.tsx');
  const data = [boxOfficeTableRow({ show: full, grosses: { thisWeek: { gross: 100 }, allTime: { gross: 200 } } })];
  const table = (component, props) => render(component, { data, ...props });
  for (const component of [ThisWeekTable, AllTimeTable]) {
    const ordinary = table(component, {});
    assert.equal(ordinary.classList.contains('compact-grosses'), false);
    assert.equal(ordinary.querySelectorAll('img').length, 1);
    const compact = table(component, { compactMobile: true });
    assert.ok(compact.classList.contains('compact-grosses'));
    assert.equal(compact.querySelectorAll('th').length, 6);
    const link = compact.querySelector('a[href="/show/play"]');
    assert.equal(link.textContent, full.title);
    const art = link.querySelector('img[width="36"]');
    assert.equal(art.getAttribute('src'), 'thumb');
    assert.equal(art.getAttribute('loading'), 'lazy');
    assert.equal(art.getAttribute('alt'), '');
    assert.ok(link.querySelector('img[src="poster"]'));
  }
  const custom = table(ThisWeekTable, { compactMobile: true, hideColumns: ['attendance'] });
  assert.equal(custom.classList.contains('compact-grosses'), false);
});

test('a rush sold online is never labelled Box Office, and one seller prints once (BRO-10235)', () => {
  const todayTix = { platform: 'TodayTix' };
  const windowRush = { location: 'Belasco Theatre box office' };
  assert.deepEqual(rushSellers({ rush: todayTix }), { general: 'TodayTix', digital: null, phone: 'TodayTix' });
  assert.equal(rushHeading(todayTix), 'Rush Tickets');
  assert.deepEqual(rushSellers({ rush: todayTix, digitalRush: todayTix }), { general: 'TodayTix', digital: null, phone: 'TodayTix' });
  assert.equal(rushSellers({ rush: { platform: 'show website' } }).phone, 'Show website');
  // & Juliet: sold at the window and on TodayTix.
  assert.deepEqual(rushSellers({ rush: { ...todayTix, ...windowRush }, digitalRush: todayTix }), { general: 'Box Office', digital: 'TodayTix', phone: 'Box Office' });
  // The Great Gatsby: the $25 on its phone row is the student price, not the box office's $40.
  assert.equal(rushSellers({ rush: { price: 40, ...windowRush }, studentRush: { price: 25 } }).phone, 'Student');
  assert.equal(rushSellers({ rush: { price: 25 }, studentRush: { price: 25 } }).phone, 'Box Office');
  assert.equal(rushPlace({ platform: 'National Theatre website' }), 'National Theatre website');
  assert.equal(rushPlace({}), 'Box office');
  assert.equal(rushHeading(windowRush), 'Box Office Rush');
  assert.equal(rushHeading({}), 'Box Office Rush');
  assert.equal(rushSellers({ digitalRush: {} }).phone, 'Digital');
  assert.equal(rushSellers({ studentRush: {} }).phone, 'Student');
  for (const file of ['LotteryRushCard', 'SortableLotteryRushTables']) {
    const source = readFileSync(new URL(`../../src/components/${file}.tsx`, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /'Box Office|>Box Office Rush</, `${file} must ask rush-sellers for the label`);
  }
});

test('one lottery price is the lowest, and names the lottery it belongs to (BRO-10235)', () => {
  const telecharge = { price: 49, platform: 'Telecharge' };
  const linc = { lottery: telecharge, specialLottery: { price: 35, name: 'LincTix' } };
  assert.deepEqual([lotteryPrice(linc), lotteryOwner(linc)], [35, 'LincTix']);
  // The Outsiders: the $79 Ponyboy seat is not the price of entering the $49 lottery.
  const ponyboy = { lottery: telecharge, specialLottery: { price: 79, name: 'Ponyboy Seat' } };
  assert.deepEqual([lotteryPrice(ponyboy), lotteryOwner(ponyboy)], [49, 'Telecharge']);
  const only = { specialLottery: { price: 35, name: 'MTC', platform: '' } };
  assert.deepEqual([lotteryPrice(only), lotteryOwner(only)], [35, 'MTC']);
  assert.equal(openLotteryPrice(linc), 49, 'LincTix is not a lottery anyone can enter');
  assert.equal(openLotteryPrice(only), undefined);
  assert.equal(openLotteryPrice({ lottery: telecharge, specialLottery: { price: 15, name: '15th Anniversary' } }), 15);
  assert.deepEqual([lotteryPrice(null), lotteryOwner(undefined)], [undefined, undefined]);
});

test('a window rush drops the link of the online rush listed beside it (BRO-10235)', () => {
  const { dropOnlineTwin } = require('../../scripts/lib/special-lottery.js');
  const online = { platform: 'TodayTix', url: 'https://www.todaytix.com/x', price: 42 };
  const both = { rush: { ...online, location: 'Belasco Theatre box office' }, digitalRush: online };
  assert.deepEqual(dropOnlineTwin(both).rush, { platform: '', url: '', price: 42, location: 'Belasco Theatre box office' });
  assert.equal(dropOnlineTwin(both).digitalRush, online);
  for (const same of [{ rush: online }, { rush: online, digitalRush: online }, {}]) assert.equal(dropOnlineTwin(same), same);
  assert.equal(require('../../scripts/lib/mobile-feed-fields.js').mobileLotteryRush(both).ru.url, '');
});
