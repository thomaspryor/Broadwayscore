import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MAX_PER_LOVED, defaultPickCity, homeRow, inSentence, lovedCount, pickFor, type PickShow, type PicksCityFile, type Taste } from '../../src/lib/picks';
import { parsePicksDevice, togglePick } from '../../src/lib/picks-device';

// The iPhone app runs the same cases against its copy of the rule (BRO-10298).
const { file, today, cases } = JSON.parse(readFileSync(path.join(__dirname, 'fixtures/picks-cases.json'), 'utf8')) as {
  file: PicksCityFile; today: string;
  cases: { name: string; ratings?: Record<string, number>; loved?: string[]; dismissed?: string[]; saved?: string[]; picks: [string, string | null][] }[];
};

for (const c of cases) {
  test(c.name, () => {
    const taste: Taste = { ratings: new Map(Object.entries(c.ratings ?? {})), loved: c.loved ?? [], dismissed: c.dismissed ?? [], saved: new Set(c.saved ?? []) };
    const got = pickFor(file, taste, today);
    assert.deepEqual(got.map((p) => [p.show.id, p.because?.title ?? null]), c.picks);
  });
}

test('one loved show never explains more than the limit', () => {
  const shows: PickShow[] = Array.from({ length: 6 }, (_, i) => ({ ...file.shows[0], id: `s${i}`, same: undefined, closingDate: undefined, m: [[0, 3, 'Same thing']] }));
  assert.equal(pickFor({ ...file, shows }, { ratings: new Map([[file.past[0].ids[0], 5]]), loved: [], dismissed: [], saved: new Set() }, today).filter((p) => p.because).length, MAX_PER_LOVED);
});

test('a loved show lifts a pick two places, not ahead of every other pick (BRO-10456)', () => {
  // Jan 2027: every explained pick led, and the first six brought back fewer hidden favorites than plain review order.
  const shows: PickShow[] = Array.from({ length: 8 }, (_, i) => ({ ...file.shows[0], id: `s${i}`, same: undefined, closingDate: undefined, m: i === 6 ? [[0, 3, 'Same thing']] : [] }));
  const got = pickFor({ ...file, shows }, { ratings: new Map([[file.past[0].ids[0], 5]]), loved: [], dismissed: [], saved: new Set() }, today);
  assert.deepEqual(got.map((p) => p.show.id), ['s0', 's1', 's2', 's3', 's6', 's4', 's5', 's7']);
});

test('home row: eight at most, always one with a link, nothing without one (BRO-10456)', () => {
  const list = (linked: number) => Array.from({ length: 12 }, (_, i) => ({ show: { ...file.shows[0], id: `s${i}` }, because: i === linked ? { title: 'X', share: 'Y' } : null }));
  const ids = (linked: number) => homeRow(list(linked)).map((p) => p.show.id).join(' ');
  assert.equal(ids(-1), '');
  assert.equal(ids(7), 's0 s1 s2 s3 s4 s5 s6 s7');
  assert.equal(ids(8), 's0 s1 s2 s3 s4 s5 s6 s8');
  assert.equal(ids(10), 's0 s1 s2 s3 s4 s5 s6 s10');
});

test('loved count: four stars and up, plus taps that have no rating', () => {
  assert.equal(lovedCount({ ratings: new Map([['a', 4], ['b', 3.5], ['c', 0]]), loved: ['a', 'c', 'd'] }), 3);
});

test('a low rating for one production outranks a tap on another', () => {
  const [bw, we] = file.past[0].ids;
  const shows: PickShow[] = [{ ...file.shows[0], id: 's', same: undefined, closingDate: undefined, m: [[0, 3, 'Same thing']] }];
  const look = (ratings: [string, number][]) => pickFor({ ...file, shows }, { ratings: new Map(ratings), loved: [bw], dismissed: [], saved: new Set() }, today).filter((p) => p.because).length;
  assert.equal(look([]), 1);
  assert.equal(look([[we, 2]]), 0);
  assert.equal(look([[bw, 0]]), 1); // seen, no stars: the tap is all there is
});

test('a shared quality reads on after "Both:"', () => {
  assert.deepEqual(['Dark comedy', 'ABBA songs', 'Greek myth', 'Irish family', 'Broad farce'].map(inSentence), ['dark comedy', 'ABBA songs', 'Greek myth', 'Irish family', 'broad farce']);
});

test('opens in the city where they saw more', () => {
  const ldn = { ...file, city: 'london' as const, past: [{ title: 'X', ids: ['x-l', 'x-n'], here: ['x-l'] }] };
  const ny = { ...file, past: [{ title: 'X', ids: ['x-l', 'x-n'], here: ['x-n'] }] };
  assert.equal(defaultPickCity({ 'new-york': ny, london: ldn }, ['x-l']), 'london');
  assert.equal(defaultPickCity({ 'new-york': ny, london: ldn }, []), 'new-york');
});

test('device storage: bad data is empty, a second tap takes the first back', () => {
  for (const raw of [null, '', '{', '[]', '"x"', '{"loved":[1,null,"a","a"]}']) assert.deepEqual(parsePicksDevice(raw).loved, raw?.includes('loved') ? ['a'] : []);
  const on = togglePick({ loved: [], dismissed: [] }, 'loved', 'a', true);
  assert.deepEqual(togglePick(on, 'loved', 'a', false).loved, []);
});

test('picks are the standard show card, not a row of their own', () => {
  // Owner, 2026-12-30: this page drew its own row, so its score, audience grade, picture and dates all differed from every other list.
  const page = readFileSync(path.join(process.cwd(), 'src/app/my-shows/picks/PicksClient.tsx'), 'utf8');
  assert.match(page, /<ShowListCard\b/);
  // The owner asked for the labelled To See button back: bookmark icon and the words, beside Seen it.
  assert.match(page, /M6 3h12v18l-6-4\.5L6 21z[\s\S]{0,60}\n\s+To See\n/);
  assert.doesNotMatch(page, /<(ScoreBadge|AudienceChip|FormatPill|CategoryBadge)\b|show\.(score|audience)\b/);
});
