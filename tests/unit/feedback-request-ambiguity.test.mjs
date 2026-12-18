import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolveEntryShowId, describeAmbiguity } = require('../../scripts/verify-feedback-requests-live.js');

const shows = [
  { id: 'ragtime-1998', title: 'Ragtime', category: 'broadway', status: 'closed', closingDate: '2000-01-16' },
  { id: 'ragtime-2025', title: 'Ragtime', category: 'broadway', status: 'open', openingDate: '2025-10-16' },
];

const shows2 = [...shows, { id: 'ragtime-tour-2026', title: 'Ragtime', category: 'broadway', status: 'open' }];

test('a missing-show tie settles on the one production added since the ask (BRO-9550)', () => {
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z', existingShowIdsAtRequest: ['ragtime-1998', 'ragtime-2025'] };
  assert.equal(resolveEntryShowId(entry, shows2), 'ragtime-tour-2026');
  assert.equal(describeAmbiguity(entry, shows2), null);
});

test('a production that was already running when asked is never taken for the one asked about', () => {
  // Codex finding: "the only running one" closed asks against an older production the reader did not mean.
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z', existingShowIdsAtRequest: ['ragtime-1998', 'ragtime-2025'] };
  assert.equal(resolveEntryShowId(entry, shows), null, 'nothing added yet: stays open');
});

test('a single match that already existed at request time is the old production, not the one asked for', () => {
  const lear = [{ id: 'lear-pitlochry-2023', title: 'Lear', category: 'off-west-end', status: 'closed' }];
  const entry = { key: 'k', title: 'Lear', market: 'off-west-end', requestedAt: '2026-11-01T00:00:00Z', existingShowIdsAtRequest: ['lear-pitlochry-2023'] };
  assert.equal(resolveEntryShowId(entry, lear), null);
  const added = [...lear, { id: 'lear-yard-2026', title: 'Lear', category: 'off-west-end', status: 'open' }];
  assert.equal(resolveEntryShowId(entry, added), 'lear-yard-2026');
  assert.equal(resolveEntryShowId({ ...entry, existingShowIdsAtRequest: undefined }, lear), 'lear-pitlochry-2023', 'old entries keep the old rule');
});

test('entries written before the record existed are not guessed, and the note no longer asks a person', () => {
  const entry = { key: 'k', title: 'Ragtime', market: 'broadway', requestedAt: '2026-11-01T00:00:00Z' };
  assert.equal(resolveEntryShowId(entry, shows), null);
  const note = describeAmbiguity(entry, shows);
  assert.match(note, /not matched automatically/);
  assert.doesNotMatch(note, /needs a human/);
});

test('the ledger records same-title ids for missing-show asks only', () => {
  const { buildEntry } = require('../../scripts/lib/feedback-request-ledger.js');
  const e = buildEntry({ kind: 'missing-show', title: 'Ragtime', workflow: 'w' }, { submissionId: 's', existingShowIdsAtRequest: ['a'] });
  assert.deepEqual(e.existingShowIdsAtRequest, ['a']);
  assert.equal(buildEntry({ kind: 'missing-image', showId: 'x' }, { submissionId: 's' }).existingShowIdsAtRequest, null);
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
  const plan = (pickedShowIds) => planContentRequestActions({ message, show, shows: catalog, pickedShowIds });
  const prompts = [];
  const answers = Array.isArray(answer) ? [...answer] : null;
  return settleAmbiguousRequest({ actions: plan([]), message, show, shows: catalog, replan: plan,
    ask: async (p) => { prompts.push(p); const a = answers ? answers.shift() : answer; if (a instanceof Error) throw a; return a; } })
    .then((r) => ({ ...r, prompt: prompts[0] || null, prompts }));
}

const TORONTO = '13-going-on-30-toronto-regional-2026';

test('a confident pick backed by the reader\'s own words settles an ambiguous ask through the router', async () => {
  const c = CASES[1190];
  const msg = 'Please add 13 Going on 30, the new one opening up north this spring';
  const r = await run(msg, '13 Going on 30', c.shows, JSON.stringify({ pick: TORONTO, confidence: 'high', evidence: 'opening up north' }));
  assert.equal(r.outcome, 'picked', JSON.stringify(r));
  assert.equal(r.actions.length, 1);
  assert.equal(r.actions[0].showId, TORONTO, JSON.stringify(r.actions));
  assert.equal(r.actions[0].pickedBy, 'model');
  assert.equal(r.actions[0].candidateIds, undefined, 'no longer parked as ambiguous');
  assert.match(r.prompt, /13-going-on-30-toronto-regional-2026/);
});

test('a pick with no distinguishing words from the reader (#1190 bare ask) keeps the router result', async () => {
  const c = CASES[1190];
  for (const evidence of ['', '13 Going on 30', 'words the reader never wrote']) {
    const r = await run('Please add 13 Going on 30', '13 Going on 30', c.shows, JSON.stringify({ pick: TORONTO, confidence: 'high', evidence }));
    assert.equal(r.outcome, 'kept', evidence);
    assert.equal(isAlreadyInCatalog(r.actions), false);
  }
});

test('no pick, a low-confidence pick, an id not offered, or a failed call keeps the router result', async () => {
  const c = CASES[1190];
  for (const answer of ['{"pick":null,"confidence":"high"}', `{"pick":"${TORONTO}","confidence":"medium","evidence":"Please add"}`, '{"pick":"hamilton","confidence":"high","evidence":"Please add"}', 'not json', new Error('down')]) {
    const r = await run('Please add 13 Going on 30', '13 Going on 30', c.shows, answer);
    assert.equal(r.outcome, 'kept', String(answer));
    assert.equal(isAlreadyInCatalog(r.actions), false);
    assert.equal(r.actions[0].candidateIds.length, 2);
  }
});

test('a pick keeps the full catalog, so a venue naming another production still wins', () => {
  // Reviewer finding: narrowing the catalog hid the other production's venue from namesAnotherProduction.
  const c = CASES[1190];
  const plain = planContentRequestActions({ message: 'Please add 13 Going on 30', show: '13 Going on 30', shows: c.shows, pickedShowIds: [TORONTO] });
  assert.equal(plain[0].pickedBy, 'model');
  assert.equal(planContentRequestActions({ message: 'Please add 13 Going on 30', show: '13 Going on 30', shows: c.shows, pickedShowIds: ['not-a-candidate'] })[0].kind, 'unroutable');
});

test('an unambiguous ask never calls the model', async () => {
  const c = CASES[1190];
  const r = await run(c.message, c.show, c.shows, '{"pick":null}');
  assert.equal(r.outcome, 'none');
  assert.equal(r.prompt, null);
});

test('the pick prompt never carries an email field, parsePick takes the last answer and rejects ids not offered', () => {
  const p = buildPickPrompt({ message: 'hi', show: 'X', candidates: [{ id: 'a', title: 'X' }, { id: 'b', title: 'X' }] });
  assert.doesNotMatch(p, /email/i);
  assert.equal(parsePick('{"pick":"c","confidence":"high"}', ['a', 'b']), null);
  assert.equal(parsePick('{"pick":"a","confidence":"high"} then {"pick":"b","confidence":"high","evidence":"e"}', ['a', 'b']).pick, 'b');
});

test('the request-time ids survive build -> merge -> JSON save -> verifier read', () => {
  const { buildEntry, mergeEntries } = require('../../scripts/lib/feedback-request-ledger.js');
  const e = buildEntry({ kind: 'missing-show', title: 'Ragtime', market: 'broadway', workflow: 'w' }, { submissionId: 's1', requestedAt: '2026-11-01T00:00:00Z', existingShowIdsAtRequest: ['ragtime-1998', 'ragtime-2025'] });
  const { ledger } = mergeEntries({ entries: [] }, [e]);
  const read = JSON.parse(JSON.stringify(ledger)).entries[0];
  assert.equal(resolveEntryShowId(read, shows2), 'ragtime-tour-2026');
});
