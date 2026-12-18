import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveEntryShowId, describeAmbiguity } = require('../../scripts/verify-feedback-requests-live.js');

const shows = [
  { id: 'ragtime-1998', title: 'Ragtime', category: 'broadway', status: 'closed', closingDate: '2000-01-16' },
  { id: 'ragtime-2025', title: 'Ragtime', category: 'broadway', status: 'open', openingDate: '2025-10-16' },
];

test('a same-title tie settles on the one production running when the reader asked (BRO-9550)', () => {
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z' };
  assert.equal(resolveEntryShowId(entry, shows), 'ragtime-2025');
  assert.equal(describeAmbiguity(entry, shows), null);
});

test('two productions running when asked stay unresolved, and the note no longer asks a person', () => {
  const both = [...shows, { id: 'ragtime-tour-2026', title: 'Ragtime', category: 'broadway', status: 'open' }];
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z' };
  assert.equal(resolveEntryShowId(entry, both), null);
  const note = describeAmbiguity(entry, both);
  assert.match(note, /not matched automatically/);
  assert.doesNotMatch(note, /needs a human/);
});

test('a run that closed after the request still counts as running when asked', () => {
  const closedLater = [shows[0], { ...shows[1], status: 'closed', closingDate: '2026-12-01' }];
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z' };
  assert.equal(resolveEntryShowId(entry, closedLater), 'ragtime-2025');
});

test('the router itself still never guesses between same-title productions (#1190 stays parked)', () => {
  const { resolveShowUsingMessage } = require('../../scripts/lib/content-request-routing.js');
  assert.equal(resolveShowUsingMessage('Ragtime', 'broadway', shows, 'Ragtime is missing reviews').ambiguous, true);
});

// The model pick that replaces the person for ambiguous asks (feedback-ambiguity-pick.js), through the REAL router.
const { CASES } = require('../../scripts/lib/feedback-rootcause-cases.js');
const { planContentRequestActions } = require('../../scripts/lib/content-request-routing.js');
const { isAlreadyInCatalog } = require('../../scripts/lib/feedback-issue-body.js');
const { settleAmbiguousRequest, parsePick, buildPickPrompt } = require('../../scripts/lib/feedback-ambiguity-pick.js');

function run(message, show, catalog, answer) {
  const plan = (c) => planContentRequestActions({ message, show, shows: c });
  let prompt = null;
  return settleAmbiguousRequest({ actions: plan(catalog), message, show, shows: catalog, replan: plan,
    ask: async (p) => { prompt = p; if (answer instanceof Error) throw answer; return answer; } }).then((r) => ({ ...r, prompt }));
}

test('a confident model pick settles an ambiguous ask through the router', async () => {
  const c = CASES[1190];
  const toronto = '13-going-on-30-toronto-regional-2026';
  const r = await run('Please add 13 Going on 30', '13 Going on 30', c.shows, JSON.stringify({ pick: toronto, confidence: 'high' }));
  assert.equal(r.outcome, 'picked');
  assert.equal(isAlreadyInCatalog(r.actions), true, JSON.stringify(r.actions));
  assert.ok(r.actions.every((a) => a.pickedBy === 'model'));
  assert.match(r.prompt, /13-going-on-30-toronto-regional-2026/);
});

test('no pick, a low-confidence pick, an id not offered, or a failed call keeps the router result', async () => {
  const c = CASES[1190];
  for (const answer of ['{"pick":null,"confidence":"high"}', '{"pick":"13-going-on-30-toronto-regional-2026","confidence":"medium"}', '{"pick":"hamilton","confidence":"high"}', 'not json', new Error('down')]) {
    const r = await run('Please add 13 Going on 30', '13 Going on 30', c.shows, answer);
    assert.equal(r.outcome, 'kept', String(answer));
    assert.equal(isAlreadyInCatalog(r.actions), false);
    assert.equal(r.actions[0].candidateIds.length, 2);
  }
});

test('an unambiguous ask never calls the model', async () => {
  const c = CASES[1190];
  const r = await run(c.message, c.show, c.shows, '{"pick":null}');
  assert.equal(r.outcome, 'none');
  assert.equal(r.prompt, null);
});

test('the pick prompt never carries an email address field and parsePick rejects ids it was not offered', () => {
  const p = buildPickPrompt({ message: 'hi', show: 'X', candidates: [{ id: 'a', title: 'X' }, { id: 'b', title: 'X' }] });
  assert.doesNotMatch(p, /email/i);
  assert.equal(parsePick('{"pick":"c","confidence":"high"}', ['a', 'b']), null);
  assert.deepEqual(parsePick('{"pick":"a","confidence":"high","reason":"r"}', ['a', 'b']), { pick: 'a', confidence: 'high', reason: 'r' });
});
