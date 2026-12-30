// BRO-10303: a show's page must describe that show. Masquerade (the immersive Phantom) carried the plot of Lermontov's
// play for 15 months because only two of the seven writers checked whose text they were saving.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const require = createRequire(import.meta.url);
const T = require('./synopsis-identity.js');
const { setSynopsis } = require('./synopsis-source.js');
const { lookUp, pickReplacement, applyOutcome } = require('../settle-synopsis-identity.js');

const WRONG = 'Arbenin, a jaded gambler in St Petersburg society, wrongly suspects his young wife Nina after she loses a bracelet at a masked ball.';
const RIGHT = 'Guests in masks follow the Phantom through the rooms of an opera house as he guides the young singer Christine and turns on those who stand between them.';
const show = (over = {}) => ({ id: 'masquerade-off-broadway-2025', title: 'Masquerade', venue: '218 West 57th Street', type: 'musical', category: 'off-broadway', openingDate: '2025-09-28', status: 'open', synopsis: WRONG, synopsisSource: 'discovery', ...over });
const v = (verdict, over = {}) => ({ verdict, why: 'reason', replacement: null, source: null, ...over });

test('two lookups must agree, or one lookup and a reader; a lookup alone never changes a text', () => {
  assert.equal(T.settle(v('other'), v('nostory')), 'bad');
  assert.equal(T.settle(v('ok'), v('ok')), 'stands');
  assert.equal(T.settle(v('people'), v('people')), 'people');
  assert.equal(T.settle(v('other'), v('ok')), 'split');
  assert.equal(T.settle(v('other'), v('ok'), ['ok', 'ok']), 'split');
  assert.equal(T.settle(v('other'), v('ok'), ['ok', 'nostory']), 'bad');
  assert.equal(T.settle(v('other'), null, ['other']), 'split');
});

test('a lookup that blames our cast keeps the text, whatever the readers said', () => {
  assert.equal(T.settle(v('other'), v('people'), ['other', 'other']), 'split'); // The Infinite Wrench held the Phantom's cast
});

test('replies are read strictly; an unusable one is no answer', () => {
  assert.deepEqual(T.parseScreenReply('```json\n{"0":"ok","1":"other","2":"maybe"}\n```'), { 0: 'ok', 1: 'other' });
  for (const bad of ['', 'no json', '{"0":"maybe"}', '{broken']) assert.equal(T.parseScreenReply(bad), null);
  assert.equal(T.parseWebReply('{"verdict":"wrong"}'), null);
  assert.equal(T.parseWebReply('{"verdict":"other","source":"https://vertexaisearch.cloud.google.com/grounding-api-redirect/x https://a.org/show"}').source, 'https://a.org/show');
});

test('a text is read once, and again when the text, title or venue changes', () => {
  const s = applyOutcome(show(), { result: 'stands' }, '2026-12-30');
  assert.equal(T.isIdentityCandidate(s), false);
  assert.equal(T.isIdentityCandidate({ ...s, synopsis: RIGHT }), true);
  assert.equal(T.isIdentityCandidate({ ...s, title: 'Masque' }), true);
  assert.equal(T.isIdentityCandidate({ ...s, venue: 'Elsewhere' }), true);
  assert.equal(T.isIdentityCandidate({ ...s, synopsis: '' }), false);
});

test('a wrong text is replaced, marked read, and cannot come back from its source', () => {
  const s = applyOutcome(show(), { result: 'bad', why: 'another play', pick: { replacement: RIGHT, source: 'https://a.org/show' } }, '2026-12-30');
  assert.equal(s.synopsis, RIGHT);
  assert.equal(s.synopsisSource, 'web-check');
  assert.equal(s.synopsisCheck.result, 'rewritten');
  assert.equal(T.isIdentityCandidate(s), false);
  setSynopsis(s, `  ${WRONG}\n`, 'show-score');
  assert.equal(s.synopsis, RIGHT);
});

test('with no replacement the text is cleared, and only the rejected text is refused', () => {
  const s = applyOutcome(show(), { result: 'bad', why: 'another play', pick: null }, '2026-12-30');
  assert.ok(!s.synopsis);
  setSynopsis(s, WRONG, 'todaytix');
  assert.ok(!s.synopsis);
  setSynopsis(s, RIGHT, 'todaytix');
  assert.equal(s.synopsis, RIGHT);
});

const voters = ['a', 'b'];
const votesOf = (...said) => async () => said.map((x) => ({ verdict: x ? { 0: x } : null }));
const askWith = (answers, asked = []) => async (engine, prompt) => { asked.push([engine, prompt]); return (answers[engine] || []).shift() || null; };

test('the engine that saw less is shown the claim and answers again', async () => {
  const asked = [];
  const ask = askWith({ openai: [v('other', { why: 'Lermontov', replacement: RIGHT, source: 'https://a.org/show' })], gemini: [v('ok'), v('other')] }, asked);
  const r = await lookUp(show(), { ask, voters, castVote: votesOf('ok', 'ok'), T });
  assert.equal(r.result, 'bad');
  assert.equal(r.pick.replacement, RIGHT);
  assert.equal(asked.length, 3);
  assert.match(asked[2][1], /Another researcher answered "other": Lermontov/);
});

test('no answer from an engine leaves the text for the next run', async () => {
  assert.equal(await lookUp(show(), { ask: askWith({}), voters, castVote: votesOf('ok', 'ok'), T }), null);
  assert.equal(await lookUp(show(), { ask: askWith({ openai: [v('other')] }), voters, castVote: votesOf('ok', 'ok'), T, said: ['other', 'other'] }), null);
});

test('a replacement needs a page behind it and every reader behind that', async () => {
  const c = { replacement: RIGHT, source: 'https://a.org/show' };
  const pick = (cand, ...said) => pickReplacement(show(), [cand], { voters, castVote: votesOf(...said), T });
  assert.equal(await pick(c, 'ok', 'ok'), c);
  assert.equal(await pick({ ...c, source: null }, 'ok', 'ok'), null);
  assert.equal(await pick(c, 'ok', 'other'), null);
  assert.equal(await pick(c, 'ok', null), undefined);
  assert.equal(await pick({ ...c, replacement: WRONG }, 'ok', 'ok'), null);
});

test('a rejected text is refused by the shared gate and by a tour copying its parent', () => {
  const { gateScrapedSynopsis } = require('./synopsis-fact-check.js');
  const { tourInheritance } = require('./tour-family.js');
  const rejected = { synopsis: '', synopsisRejected: [T.textHash(WRONG)] };
  assert.match(gateScrapedSynopsis(show(rejected), WRONG, { showsById: {}, checkAuthor: false }).reason, /already found/);
  const parent = show({ id: 'p', category: 'broadway' });
  const tour = (over) => show({ id: 't', category: 'tour', synopsis: '', ...over });
  assert.equal(tourInheritance(tour({}), parent).synopsis, WRONG);
  assert.ok(!tourInheritance(tour(rejected), parent)?.synopsis);
});

test('a credits lookup that fails is asked again, not stamped as read', async () => {
  const ask = askWith({ openai: [v('people')], gemini: [v('people')] });
  assert.equal(await lookUp(show(), { ask, voters, castVote: votesOf('ok', 'ok'), T }), null);
});

test('a text the lookups could not agree on is read again after a month', () => {
  const s = applyOutcome(show(), { result: 'stands', doubt: 'other' }, '2026-12-30');
  assert.equal(T.isIdentityCandidate(s, Date.parse('2027-01-15')), false);
  assert.equal(T.isIdentityCandidate(s, Date.parse('2027-02-15')), true);
});

test('an outage never clears a text, and a tour is never left without one', async () => {
  const bad = () => askWith({ openai: [v('other', { replacement: RIGHT, source: 'https://a.org/show' })], gemini: [v('other')] });
  assert.equal(await lookUp(show(), { ask: bad(), voters, castVote: votesOf(null, null), T }), null);
  assert.equal((await lookUp(show(), { ask: bad(), voters, castVote: votesOf('ok', 'other'), T })).pick, null);
  assert.equal((await lookUp(show({ category: 'tour' }), { ask: bad(), voters, castVote: votesOf('ok', 'other'), T })).result, 'stands');
});

test('credits both lookups give replace unsourced ones that neither found', () => {
  const ours = [{ name: 'Rafael Bonachela', role: 'Director' }];
  const a = T.parsePeopleReply('{"team":[{"name":"Gene Peterson","role":"Director"},{"name":"Solo Name","role":"Music"},{"name":"X Y","role":"Usher"}],"source":"https://www.a.org/360"}');
  const b = T.parsePeopleReply('{"team":[{"name":"Gene Petersón","role":"Director"}],"source":null}');
  assert.deepEqual(T.agreedTeam(ours, a, b), [{ name: 'Gene Peterson', role: 'Director', _source: 'a.org/360 (BRO-10303)' }]);
  assert.equal(T.agreedTeam([{ ...ours[0], _source: 'x' }], a, b), null); // sourced credits stay
  assert.equal(T.agreedTeam([{ name: 'Gene Peterson', role: 'Director' }, { name: 'Lee Light', role: 'Lighting Design' }], a, b), null);
  assert.equal(T.agreedTeam([{ name: 'Gene Peterson', role: 'Director' }, { name: 'Mo Baton', role: 'Music Director' }], a, b), null);
  assert.deepEqual(T.agreedTeam([...ours, { name: 'Lee Light', role: 'Lighting Design' }], a, b).map((m) => m.name), ['Lee Light', 'Gene Peterson']);
  const kept = T.agreedTeam([...ours, { name: 'Will Penn', role: 'Playwright', _source: 'x' }, { name: 'Solo Name', role: 'Composer' }], a, b);
  assert.deepEqual(kept.map((m) => m.name), ['Will Penn', 'Solo Name', 'Gene Peterson']);
  assert.equal(T.agreedTeam(ours, a, { team: [] }), null);
  assert.deepEqual(T.agreedTeam(ours, a, { team: [{ name: 'Una Other', role: 'Book' }], source: null }), []); // Sondheim on a circus show: gone even when the lookups disagree
  const frayn = [{ name: 'Mike Frayn', role: 'Author' }, ...ours];
  const both = { team: [{ name: 'Mike Frayn', role: 'Playwright' }], source: 'https://x.org/c' };
  assert.deepEqual(T.agreedTeam(frayn, both, both).map((m) => m.role), ['Author']); // not listed twice
  const s = applyOutcome(show(), { result: 'people', why: 'w', team: T.agreedTeam(ours, a, b) }, '2026-12-30');
  assert.equal(s.creativeTeam[0].name, 'Gene Peterson');
  assert.equal(s.synopsis, WRONG);
});

test('a long run is judged on who is in it now, not on who opened it (The Mousetrap, Wicked)', () => {
  const cast = [{ name: 'Emma K', role: 'Elphaba' }];
  assert.match(T.describeShow({ ...show(), status: 'open', openingDate: '2006-09-27', cast }), /Latest cast of this long run/);
  assert.match(T.describeShow({ ...show(), status: 'closed', openingDate: '2026-01-01', closingDate: '2026-02-01', cast }), /\. Cast: Emma K/);
  for (const p of [T.buildWebPrompt(show()), T.buildScreenPrompt([show()])]) assert.match(p, /later company, a replacement actor or a later resident director of the SAME run is right/);
});

test('an empty --show= is refused rather than read as "every show"', () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../settle-synopsis-identity.js', import.meta.url)), '--show='], { encoding: 'utf8', timeout: 20000 });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.stdout, /this run:/);
});
