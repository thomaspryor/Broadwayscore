// BRO-10466, RULE21: fixture-only replay of the 24 reported productions. No live data or model calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/sibling-type-mismatch');
const T = require('../../scripts/lib/show-type-settlement');
const row = (id, title, extra = {}) => ({ id, title, type: 'play', category: 'regional',
  venue: 'Fixture Theatre', status: 'closed', openingDate: '2023-10-01', ...extra });
const peer = (title, extra = {}) => row('musical-sibling', title, { type: 'musical', ...extra });
const web = kind => ({ kind, source: 'https://theatre.example/production',
  evidence: 'The venue identifies this exact production and its credited authors.' });

// Decisions are sourced in docs/bro-10466-type-audit.md. Model answers below are fixtures,
// testing the decision machinery, not pretending that a live model vote took place.
const cases = [
  ['company-off-west-end-2027', 'Company', 'musical'],
  ['frozen-2004', 'Frozen', 'play', 'frozen-bryony-lavery-play'],
  ['she-loves-me-regional-2026', 'She Loves Me', 'musical'],
  ['sylvia-2015', 'Sylvia', 'play'],
  ['hedwig-and-the-angry-inch-new-regional-2026', 'Hedwig and the Angry Inch', 'musical'],
  ['aladdin-off-west-end-2027', 'Aladdin', 'play'],
  ['jekyll-and-hyde-royal-lyceum-edinburgh-regional-2024', 'Jekyll & Hyde', 'play'],
  ['godspell-regional-2025', 'Godspell', 'musical'],
  ['la-cage-aux-folles-regional-2026', 'La Cage aux Folles', 'musical'],
  ['the-little-mermaid-regional-2026', 'The Little Mermaid', 'play'],
  ['mel-brooks-young-frankenstein-hope-mill-regional-2025', "Mel Brooks' Young Frankenstein", 'musical'],
  ['beauty-and-the-beast-off-broadway-2014', 'Beauty and the Beast', 'play'],
  ['passion-1983', 'Passion', 'play', 'passion-nichols-play'],
  ['peter-pan-off-west-end-2026', 'Peter Pan', 'musical'],
  ['the-secret-garden-off-west-end-2024', 'The Secret Garden', 'play'],
  ['the-wind-in-the-willows-off-west-end-2026', 'The Wind in the Willows', 'play'],
  ['the-full-monty-west-end-2014', 'The Full Monty', 'play', 'the-full-monty-beaufoy-stage-play-set-in-sheffield'],
  ['the-full-monty-uk-tour-regional-2023', 'The Full Monty', 'play'],
  ['baby-off-west-end-2026', 'Baby', 'play', 'baby-gurpreet-kaur-bhatti-play'],
  ['alice-in-wonderland-off-west-end-2026', 'Alice in Wonderland', 'play', 'alice-in-wonderland-wildhorn-murphy-woolverton-musical'],
  ['alice-in-wonderland-off-west-end-2025', 'Alice in Wonderland', 'play'],
  ['ride-the-cyclone-off-west-end-2026', 'Ride the Cyclone', 'musical'],
  ['ride-the-cyclone-regional-2026', 'Ride the Cyclone', 'musical'],
  ['london-road-regional-2023', 'London Road', 'musical'],
];

for (const [id, title, kind, workKey] of cases) {
  test(`reported case: ${id} resolves to ${kind}, never from a title vote alone`, () => {
    const show = row(id, title, { ...(workKey ? { workKey } : {}), typeCheck: { result: 'stands' } });
    const sibling = peer(title.replace(/^Mel Brooks' /, '').replace('&', 'and'));
    const rows = [show, sibling];
    const candidates = S.selectTypeCandidates(rows);
    if (workKey) {
      assert.equal(candidates.length, 0, 'known separate works are not put up for a majority vote');
      return;
    }
    assert.equal(candidates.length, 1, 'old regional and already-checked records must reach the source check');
    const mismatch = candidates[0].mismatch;
    assert.equal(S.settleSiblingType(mismatch, null, ['musical', 'musical'], '2027-01-01'), null);
    const decision = S.settleSiblingType(mismatch, web(kind), [kind, kind], '2027-01-01');
    assert.equal(decision.fields?.type || show.type, kind);
    assert.equal(show.type, 'play', 'selection and voting do not mutate source data');
    if (kind === 'play') {
      assert.equal(decision.fields, undefined);
      assert.equal(decision.typeCheck.source, web(kind).source);
    }
  });
}

test('the same title is compared conservatively, with ampersands and author billing normalized', () => {
  assert.equal(S.titleKey('Jekyll & Hyde'), S.titleKey('Jekyll and Hyde'));
  assert.equal(S.titleKey('Mel Brooks’ Young Frankenstein'), S.titleKey('Young Frankenstein'));
  assert.notEqual(S.titleKey('Frankenstein'), S.titleKey('Young Frankenstein'));
  assert.deepEqual(S.findSiblingTypeMismatches([row('p', ''), peer('')]), []);
  assert.deepEqual(S.findSiblingTypeMismatches([row('p', 'Company'), peer('Company: A Different Story')]), []);
});

test('only a musical majority of other productions queues a check; duplicate self is excluded', () => {
  const p = row('p', 'Example');
  assert.equal(S.findSiblingTypeMismatches([p, peer('Example')]).length, 1);
  assert.equal(S.findSiblingTypeMismatches([p, peer('Example'), row('p2', 'Example')]).length, 0);
  assert.equal(S.findSiblingTypeMismatches([p, { ...peer('Example'), id: 'p' }]).length, 0);
  assert.equal(S.findSiblingTypeMismatches([{ ...p, genre: 'dance' }, peer('Example')]).length, 0);
});

test('known different writers, work keys and genuine plays are never retyped by sibling detection', () => {
  const p = row('p', 'Frozen', { creativeTeam: [{ name: 'Bryony Lavery', role: 'Playwright' }] });
  const m = peer('Frozen', { creativeTeam: [{ name: 'Robert Lopez', role: 'Music' }] });
  assert.equal(S.findSiblingTypeMismatches([p, m]).length, 0);
  assert.equal(S.findSiblingTypeMismatches([row('p', 'Frozen', { workKey: 'lavery-play' }), m]).length, 0);
  const linked = { ...p, sameWorkAs: [m.id] };
  assert.equal(S.findSiblingTypeMismatches([linked, m]).length, 1);
});

test('a conclusive sourced play vote is cached; changed production evidence reopens it', () => {
  const p = row('p', 'Aladdin');
  const rows = [p, peer('Aladdin')];
  const mismatch = S.findSiblingTypeMismatches(rows)[0];
  p.typeCheck = S.settleSiblingType(mismatch, web('play'), ['play', 'play'], '2027-01-01').typeCheck;
  assert.equal(S.selectTypeCandidates(rows).length, 0);
  assert.equal(S.findSiblingTypeMismatches([...rows].reverse())[0].key, mismatch.key);
  p.synopsis = 'New source evidence of a different adaptation';
  assert.equal(S.selectTypeCandidates(rows).length, 1);
});

test('uncertain, disagreeing, failed or solitary votes remain pending', () => {
  const mismatch = S.findSiblingTypeMismatches([row('p', 'Company'), peer('Company')])[0];
  for (const kinds of [['musical', 'play'], ['unsure', 'unsure'], ['musical', null], [], ['play', 'play']]) {
    assert.equal(S.settleSiblingType(mismatch, web('musical'), kinds, '2027-01-01'), null);
  }
  assert.equal(S.settleSiblingType(mismatch, web('musical'), ['musical', 'musical', null], '2027-01-01').fields.type, 'musical');
});

test('an importer restoring the wrong play default cannot hide behind the earlier musical verdict', () => {
  const show = row('p', 'Company');
  const rows = [show, peer('Company')];
  const mismatch = S.findSiblingTypeMismatches(rows)[0];
  const settled = S.settleSiblingType(mismatch, web('musical'), ['musical', 'musical'], '2027-01-01');
  Object.assign(show, settled.fields, { typeCheck: settled.typeCheck });
  assert.equal(S.selectTypeCandidates(rows).length, 0);
  show.type = 'play';
  assert.equal(S.selectTypeCandidates(rows).length, 1);
  assert.equal(S.newSiblingTypeMismatches([{ ...show, type: 'musical' }, rows[1]], rows).length, 1);
});

test('an unresolved source cannot starve other mismatches in the next capped run', () => {
  const p = row('p', 'Company', { openingDate: null });
  const q = row('q', 'Godspell');
  const rows = [p, peer('Company'), q, peer('Godspell', { id: 'other-musical' })];
  const first = S.selectTypeCandidates(rows)[0];
  assert.equal(first.show.id, 'p');
  p.typeCheck = S.unresolvedSiblingType(first.mismatch, '2027-01-01').typeCheck;
  assert.deepEqual(S.selectTypeCandidates(rows).map(c => c.show.id), ['q', 'p']);
  assert.equal(p.typeCheck.siblingKey, undefined, 'failed check is not a conclusive cache entry');
  p.venue = 'New evidence';
  assert.equal(S.selectTypeCandidates(rows)[0].show.id, 'p', 'changed evidence is tried promptly');
});

test('source check requires an actual tool citation, production evidence and an external web URL', () => {
  const valid = { text: JSON.stringify(web('musical')), citations: [{ url: web('musical').source }] };
  assert.deepEqual(S.parseSiblingWebReply(valid), web('musical'));
  for (const change of [{ citations: [] }, { text: 'not JSON' }, { text: JSON.stringify({ ...web('musical'), evidence: '' }) },
    { text: JSON.stringify({ ...web('musical'), source: 'https://broadwayscorecard.com/show/x' }), citations: [{ url: 'https://broadwayscorecard.com/show/x' }] },
    { text: JSON.stringify(web('unsure')) }, { text: JSON.stringify({ ...web('musical'), source: 'file:///tmp/x' }) }]) {
    assert.equal(S.parseSiblingWebReply({ ...valid, ...change }), null);
  }
  assert.match(S.buildSiblingWebPrompt(row('p', 'Aladdin')), /Pantomimes/);
  assert.match(S.buildSiblingVotePrompt(row('p', 'Aladdin'), web('play')), /same-title productions are not evidence/);
});

test('new and changed importer rows trigger comparison, unrelated writes do not', () => {
  const before = [peer('Company')];
  const after = [...before, row('p', 'Company')];
  assert.deepEqual(S.newSiblingTypeMismatches(before, after).map(m => m.show.id), ['p']);
  assert.deepEqual(S.newSiblingTypeMismatches(after, structuredClone(after)), []);
  const changed = structuredClone(after);
  changed[1].venue = 'Another Theatre';
  assert.deepEqual(S.newSiblingTypeMismatches(after, changed).map(m => m.show.id), ['p']);
});

test('ordinary synopsis eligibility still works without any sibling context', () => {
  assert.equal(T.isTypeCandidate(undefined), false);
  assert.equal(T.isTypeCandidate(null), false);
  assert.equal(T.isTypeCandidate(row('p', 'A new show', { category: 'off-west-end', status: 'open', synopsis: 'x'.repeat(80) })), true);
  assert.equal(T.isTypeCandidate(row('p', 'A new show')), false);
});

test('the real importer save compares new rows and keeps ambiguous types for the source-backed settler', () => {
  const { createShowsWriteGuard } = require('../../scripts/lib/shows-write-guard');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sibling-types-'));
  const originalLog = console.log;
  const logs = [];
  try {
    const file = path.join(dir, 'shows.json');
    const fillers = Array.from({ length: 40 }, (_, i) => row(`f${i}`, `Fixture ${i}`));
    fs.writeFileSync(file, JSON.stringify({ _meta: {}, shows: [...fillers, peer('Company', { category: 'broadway', venue: 'Other Theatre' })] }));
    const guard = createShowsWriteGuard(file);
    const data = guard.loadShows();
    data.shows.push(row('p', 'Company'));
    console.log = (...args) => logs.push(args.join(' '));
    guard.saveShows(data);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8')).shows;
    assert.equal(saved.find(s => s.id === 'p').type, 'play');
    assert.ok(logs.some(s => s.includes('1 new sibling type mismatch(es)')));
    assert.deepEqual(S.selectTypeCandidates(saved).map(c => c.show.id), ['p']);
  } finally {
    console.log = originalLog;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('a type set by a data edit is never reopened by the sibling vote', () => {
  const show = row('p', 'Company', { typeCheck: { result: 'set by a data edit' } });
  assert.equal(S.selectTypeCandidates([show, peer('Company')]).length, 0);
  assert.deepEqual(S.newSiblingTypeMismatches([], [show, peer('Company')]), []);
});

test('an unresolved sibling lookup does not use up the ordinary synopsis check', () => {
  const show = row('p', 'Company', { category: 'west-end', status: 'open', synopsis: 'x'.repeat(100) });
  const [m] = S.findSiblingTypeMismatches([show, peer('Company')]);
  const { typeCheck } = S.unresolvedSiblingType(m, '2027-01-01');
  assert.equal(T.isTypeCandidate({ ...show, typeCheck }), true);
});

test('a citation with tracking parameters or a trailing slash still counts', () => {
  const result = { text: JSON.stringify(web('musical')), citations: [{ url: 'https://theatre.example/production/?utm_source=openai' }] };
  assert.deepEqual(S.parseSiblingWebReply(result), web('musical'));
});

test('a long sibling queue does not crowd ordinary shows out of a run', () => {
  const rows = Array.from({ length: 9 }, (_, i) => [row(`p${i}`, `Title ${i}`), peer(`Title ${i}`, { id: `m${i}` })]).flat();
  rows.push(row('new', 'Unrelated', { category: 'west-end', status: 'open', synopsis: 'x'.repeat(100) }));
  const queue = S.selectTypeCandidates(rows);
  assert.equal(queue[6].show.id, 'new');
  const { first, rest } = S.splitSiblingQueue(queue);
  assert.deepEqual([first.length, rest.length], [6, 3]);
  const script = fs.readFileSync(new URL('../../scripts/settle-show-types.js', import.meta.url), 'utf8');
  assert.match(script, /await readSiblings\(first\);[\s\S]*await pool\([\s\S]*await readSiblings\(rest\);/);
});
