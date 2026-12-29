import test from 'node:test';
import assert from 'node:assert/strict';
import { firstSentence } from '../../src/lib/formatting';
import { gateScore } from '../../src/lib/gate-score';
import { points } from '../../src/lib/stats-ui/format';
import { readdirSync, readFileSync } from 'node:fs';

test('firstSentence keeps a whole entry time (BRO-10235)', () => {
  assert.equal(firstSentence('Opens 9 a.m. to 3 p.m. day before. Winners drawn at 4 PM.'), 'Opens 9 a.m. to 3 p.m. day before');
  assert.equal(firstSentence('Lottery opens 9 AM day prior, closes 3 PM day prior.'), 'Lottery opens 9 AM day prior, closes 3 PM day prior');
  assert.equal(firstSentence('Opens 9 a.m. ET, closes 3 p.m. Monday to Friday. Free.'), 'Opens 9 a.m. ET, closes 3 p.m. Monday to Friday');
  assert.equal(firstSentence('Thursdays at 10 AM'), 'Thursdays at 10 AM');
});

test('a one point gap says "1 pt", and no Stats screen writes the unit itself', () => {
  assert.deepEqual([1, -1, 0, 3].map(points), ['1 pt', '-1 pt', '0 pts', '3 pts']);
  const dir = new URL('../../src/components/my-shows/stats/', import.meta.url);
  for (const f of readdirSync(dir)) assert.doesNotMatch(readFileSync(new URL(f, dir), 'utf8'), /\} pts\b/, f);
});

test('below the review minimum every discount page leaves the score blank (BRO-10235)', () => {
  const show = { id: 'x-2026', category: 'west-end' as const, criticScore: { score: 87, reviewCount: 4, tier1Count: 1, tier2Count: 1 } };
  assert.equal(gateScore(show as never as Parameters<typeof gateScore>[0]).criticScore?.score, null);
  const five = { ...show, criticScore: { ...show.criticScore, reviewCount: 5 } } as never as Parameters<typeof gateScore>[0];
  assert.equal(gateScore(five), five);
  for (const market of ['', 'west-end/']) for (const page of ['lotteries', 'rush', 'standing-room', 'discount-tickets', 'best-value']) {
    const source = readFileSync(new URL(`../../src/app/${market}${page}/page.tsx`, import.meta.url), 'utf8');
    assert.match(source, /gateScore\((item\.)?show\)/, market + page);
    if (/discount|value/.test(page)) assert.doesNotMatch(source, /show\.criticScore\?\.score/, `${market}${page} prints an ungated score`);
  }
});
