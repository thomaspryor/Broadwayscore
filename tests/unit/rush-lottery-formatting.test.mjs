import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
require('tsx/cjs/api').register();
const React = require('react');
globalThis.React = React;
const { renderToStaticMarkup } = require('react-dom/server');
const { JSDOM } = require('jsdom');
const Card = require('../../src/components/LotteryRushCard.tsx').default;
const shows = [
  { id: 'missing', title: 'Missing fields', rush: { type: 'digital', url: 'https://example.com/rush', platform: 'Example', price: 35 }, lottery: { price: 30 } },
  { id: 'full', title: 'Full fields', rush: { type: 'general', time: '10 AM', instructions: 'Daily', price: 40 }, lottery: { platform: 'Example', time: 'Noon', price: 30 } },
  { id: 'details', title: 'Details only', rush: { instructions: 'At box office', price: 40 }, lottery: { time: 'Noon', price: 30 } },
].map(s => ({ ...s, slug: s.id, status: 'open', venue: 'Theatre' }));
function renderGuide() {
  const Module = require('node:module');
  const original = Module._load;
  let Guide;
  try {
    Module._load = function(id, ...args) {
      if (id === '@/lib/data-core') return { getBroadwayShows: () => shows };
      if (id === '@/lib/data-lottery') return { getLotteryRush: id => shows.find(s => s.id === id), getLotteryShowCount: () => 3, getRushShowCount: () => 3 };
      const json = /\bdata\/([\w-]+)\.json$/.exec(id)?.[1];
      const standins = { 'west-end-venues': [], 'curated-historical-shows': [], 'score-gate-overrides': {}, 'city-hubs': { hubs: {} } };
      if (json in standins) return standins[json];
      return original.call(this, id, ...args);
    };
    Guide = require('../../src/app/guides/cheap-broadway-tickets/page.tsx').default;
  } finally { Module._load = original; }
  return new JSDOM(renderToStaticMarkup(React.createElement(Guide))).window.document;
}
test('guide joins only present fields and links digital rush', () => {
  const doc = renderGuide();
  const cards = [...doc.querySelectorAll('#shows .card')];
  const lines = card => [...card.querySelectorAll('p')].map(p => p.textContent.trim());
  assert.ok(lines(cards[0]).includes('Rush: digital • Get rush tickets →'));
  assert.ok(lines(cards[0]).includes('Lottery:'));
  assert.equal(cards[0].querySelector('a[href="https://example.com/rush"]').textContent, 'Get rush tickets →');
  assert.ok(lines(cards[1]).includes('Rush: general • 10 AM • Daily'));
  assert.ok(lines(cards[1]).includes('Lottery: Example • Noon'));
  assert.ok(lines(cards[2]).includes('Rush: At box office'));
  assert.ok(lines(cards[2]).includes('Lottery: Noon'));
});
test('show card handles incomplete options without separators', () => {
  const html = renderToStaticMarkup(React.createElement(Card, { showId: 'x', showName: 'X', showStatus: 'open', data: shows[0] }));
  assert.doesNotMatch(new JSDOM(html).window.document.body.textContent, /[•·]/);
  assert.match(html, /https:\/\/example.com\/rush/);
});
test('rush listings do not print separators without both fields', () => {
  for (const path of ['src/app/rush/page.tsx', 'src/app/west-end/rush/page.tsx', 'src/app/lotteries/page.tsx', 'src/app/west-end/lotteries/page.tsx']) {
    const source = readFileSync(path, 'utf8');
    assert.doesNotMatch(source, /\} · \{rush\.time|> · \{digitalRush\.time\}|> · \{lottery\.time/);
  }
});
