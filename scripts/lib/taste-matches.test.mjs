// BRO-10298: what the model may and may not put into data/taste-matches.json.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { titleKey, chooseAnchors, showsToMatch, buildMessages, cleanWhy, parseMatches, buildCheck, dropBad, mergeMatches } = require('./taste-matches.js');

const anchors = [{ key: 'hadestown', title: 'Hadestown' }, { key: 'six', title: 'Six' }];
const batch = [{ id: 'a', title: 'The Six', type: 'musical', synopsis: 'x' }, { id: 'b', title: 'B', synopsis: 'y' }];

test('one key per title across productions and spellings', () => {
  assert.equal(titleKey('The Outsiders'), titleKey('Outsiders'));
  for (const [a, b] of [['SIX the Musical', 'SIX'], ['Cabaret at the Kit Kat Club', 'Cabaret'], ['Harry Potter And The Cursed Child: Both Parts', 'Harry Potter and the Cursed Child'], ['School of Rock – The Musical', 'School of Rock']]) assert.equal(titleKey(a), titleKey(b), a);
  assert.notEqual(titleKey('High School Musical'), titleKey('High School'));
  assert.equal(titleKey('Les Misérables'), titleKey('Les Miserables'));
  assert.equal(titleKey('& Juliet'), titleKey('And Juliet'));
  assert.equal(titleKey(null), '');
});

test('anchors: audience volume adds up across productions; suppressed sources and tours do not count', () => {
  const shows = [
    { id: '1', title: 'Big', category: 'broadway' }, { id: '2', title: 'Big', category: 'west-end' },
    { id: '3', title: 'Mid', category: 'broadway' }, { id: '4', title: 'Tour', category: 'tour' }, { id: '5', title: 'None', category: 'broadway' },
  ];
  const buzz = { 1: { sources: { a: { reviewCount: 60 } } }, 2: { sources: { a: { reviewCount: 60 } } }, 3: { sources: { a: { reviewCount: 100 }, reddit: { reviewCount: 900, suppressed: true } } }, 4: { sources: { a: { reviewCount: 999 } } } };
  assert.deepEqual(chooseAnchors(shows, buzz).map((a) => a.title), ['Big', 'Mid']);
});

test('parse drops unknown titles, itself, weak ones, duplicates and wordy reasons', () => {
  const got = parseMatches(JSON.stringify({ r: [
    { id: 'a', m: [{ t: 'Six', s: 3, why: 'Itself' }, { t: 'hadestown', s: 2, why: 'mythic stories — sung.' }, { t: 'Hadestown', s: 3, why: 'Again' }] },
    { id: 'b', m: [{ t: 'Cats', s: 3, why: 'Not listed' }, { t: 'Six', s: 1, why: 'Weak one' }, { t: 'Hadestown', s: 3, why: 'one two three four five six seven eight nine ten' }] },
    { id: 'zzz', m: [] },
  ] }), batch, anchors);
  assert.deepEqual(got, { a: { t: 'The Six', m: [{ t: 'Hadestown', s: 2, why: 'Mythic stories, sung' }] }, b: { t: 'B', m: [] } });
  assert.throws(() => parseMatches('{}', batch, anchors));
  assert.equal(cleanWhy(''), null);
});

test('the best-known titles are asked about on their own and added to the rest', () => {
  assert.ok(buildMessages(batch, anchors)[1].content.includes('FAMOUS: Hadestown | Six'));
  const got = parseMatches(JSON.stringify({ r: [{ id: 'b', m: [{ t: 'Six', s: 2, why: 'Pop concert' }], f: [{ t: 'Hadestown', s: 3, why: 'Doomed love' }, { t: 'Six', s: 3, why: 'Again' }] }] }), batch, anchors);
  assert.deepEqual(got.b.m, [{ t: 'Hadestown', s: 3, why: 'Doomed love' }, { t: 'Six', s: 2, why: 'Pop concert' }]);
});

test('a show is never matched with its own spin-off', () => {
  const party = [{ id: 'p', title: 'Hadestown Live in Concert', synopsis: 's' }];
  assert.deepEqual(parseMatches(JSON.stringify({ r: [{ id: 'p', m: [{ t: 'Hadestown', s: 3, why: 'Same songs' }] }] }), party, anchors).p.m, []);
});

test('a claim the second look turns down leaves the file, and an unreadable check stops the batch', () => {
  const found = { a: { t: 'A', m: [{ t: 'Six', s: 3, why: 'Pop concert' }, { t: 'Hadestown', s: 2, why: 'Real queens' }] }, b: { t: 'B', m: [{ t: 'Six', s: 2, why: 'Tudor wit' }] } };
  const { rows, messages } = buildCheck(found, { a: 'syn' });
  assert.match(messages[1].content, /2\. A: A \| B: Hadestown \| claim: Real queens/);
  const kept = dropBad(found, rows, '{"bad":[2, 99, "x"]}');
  assert.deepEqual(kept.a.m.map((x) => x.t), ['Six']);
  assert.equal(kept.b.m.length, 1);
  assert.equal(kept.b.m[0].why, 'Tudor wit');
  const said = dropBad(found, rows, '{"bad":[],"say":{"1":"a pop concert with a story.","3":"one two three four five six seven eight nine ten"}}');
  assert.deepEqual([said.a.m[0].why, said.b.m[0].why], ['A pop concert with a story', 'Tudor wit']); // too long: the first wording stays
  assert.equal(dropBad(found, rows, '{"bad":[],"say":{"3":"wit with theatrical stakes"}}').b.m[0].why, 'Tudor wit'); // review-speak never replaces plain words
  assert.throws(() => dropBad(found, rows, '{}'));
});

test('only running shows with a synopsis and no entry are asked about; closed ones leave the file', () => {
  const shows = [
    { id: 'a', status: 'open', category: 'broadway', synopsis: 's' }, { id: 'b', status: 'previews', category: 'off-west-end', synopsis: 's' },
    { id: 'c', status: 'closed', category: 'broadway', synopsis: 's' }, { id: 'd', status: 'open', category: 'regional', synopsis: 's' }, { id: 'e', status: 'open', category: 'broadway' },
  ];
  assert.deepEqual(showsToMatch(shows, { a: { m: [] } }).map((s) => s.id), ['b']);
  assert.deepEqual(showsToMatch(shows, { a: {} }, { all: true }).map((s) => s.id), ['a', 'b']);
  assert.deepEqual(Object.keys(mergeMatches({ a: 1, c: 1 }, { b: 1 }, shows)), ['a', 'b']);
});

test('the prompt holds public titles and synopses and nothing else', () => {
  const text = JSON.stringify(buildMessages(batch, anchors));
  assert.ok(text.includes('Hadestown | Six'));
  assert.doesNotMatch(readFileSync(new URL('../generate-taste-matches.js', import.meta.url), 'utf8'), /supabase|ratings|user_id/i);
});

test('the committed file follows the rules', () => {
  const { shows } = JSON.parse(readFileSync(new URL('../../data/taste-matches.json', import.meta.url), 'utf8'));
  assert.ok(Object.keys(shows).length > 100);
  for (const [id, { t, m }] of Object.entries(shows)) for (const x of m) {
    assert.equal(cleanWhy(x.why), x.why, `${id}: ${x.why}`);
    assert.ok(x.s === 2 || x.s === 3);
    assert.notEqual(titleKey(x.t), titleKey(t), `${id} is matched with itself`);
  }
});

test('the daily job never runs on the per-show dispatches', () => {
  const yml = readFileSync(new URL('../../.github/workflows/generate-related-shows.yml', import.meta.url), 'utf8');
  const job = yml.slice(yml.indexOf('\n  taste-matches:'));
  assert.match(job, /github\.event\.schedule == '40 4 \* \* \*' \|\| \(github\.event_name == 'workflow_dispatch' && !inputs\.show_filter\)/);
  assert.match(job, /concurrency:\s+group: taste-matches/);
});
