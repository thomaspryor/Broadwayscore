// BRO-8561: record what the owner actually sent (subject + opening paragraph)
// and feed the owner's edits back to the subject writer as style examples.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { reconcileEdition } from './verify-sent-vs-state.mjs';
import { writeSubject, writerPrompt, buildPool } from './subject-writer.mjs';

const require_ = createRequire(import.meta.url);
const { extractSentLede, ownerEditPairs, ownerEditsPromptBlock, editDiffReport, carrySentFields, recordSentCopy } = require_('../lib/newsletter-sent-edits.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(__dirname, '..', '..');
const fixture = JSON.parse(fs.readFileSync(path.join(repo, 'tests/newsletter/fixtures/sent-broadcast-bw-2026-11-23.json'), 'utf8'));
const getFull = async (id) => fixture.broadcasts[id];
const slugToId = new Map([['seven-guitars-2026', 'sg'], ['other-bodies-2026', 'ob'], ['pride-2026', 'pr']]);
const quiet = { log: () => {}, warn: () => {} };

const draftState = () => ({
  issues: [
    { weekStart: '2026-11-23', edition: 'broadway', featuredShowIds: ['sg', 'ob'], subject: 'Seven Guitars at 86/100 from 20 critics, one of 3 openings',
      ai: { subject: 'Seven Guitars at 86/100 from 20 critics, one of 3 openings', lede: 'Seven Guitars is the story of the week at 86/100, and critics broadly liked it without a single negative review. Off-Broadway, critics also broadly liked Other Bodies (78) & more.' } },
    { weekStart: '2026-11-23', edition: 'west-end', featuredShowIds: ['pr'], subject: 'Nine openings: A Christmas Carol at 80/100 from 20 critics',
      draftLede: '*A Christmas Carol* lands at a strong 80/100.' },
  ],
});

test('verify-sent-vs-state records sentSubject and sentLede from a fixture broadcast (--fix)', async () => {
  const state = draftState();
  const r = await reconcileEdition({ edition: 'broadway', all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  assert.equal(r.recorded, true);
  assert.ok(!r.drift, 'featured shows match: no drift');
  const bw = state.issues[0];
  assert.equal(bw.sentSubject, "It's A Wonderful Life opens to decent reviews, with 3 strong Off-BW shows");
  assert.equal(bw.sentLede, 'Seven Guitars is the story of the week at 86/100, without a single negative review. Off-Broadway, critics also broadly liked Other Bodies (78) & more.');
  assert.equal(bw.sentBroadcastId, 'sent-bw');
  assert.equal(bw.subject, 'Seven Guitars at 86/100 from 20 critics, one of 3 openings', 'draft subject kept next to the sent one');
  // Second run is a no-op.
  const again = await reconcileEdition({ edition: 'broadway', all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  assert.equal(again.recorded, false);
});

test('without --fix nothing is written to the issue', async () => {
  const state = draftState();
  const r = await reconcileEdition({ edition: 'broadway', all: fixture.list, getFull, state, slugToId, doFix: false, ...quiet });
  assert.ok(!r.recorded);
  assert.equal(state.issues[0].sentSubject, undefined);
});

test('a broadcast sent before the LEDE_START marker existed: the lede div above the body', async () => {
  const state = draftState();
  await reconcileEdition({ edition: 'west-end', all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  assert.equal(state.issues[1].sentLede, 'A Christmas Carol lands at a strong 80/100.');
  assert.equal(extractSentLede('<p>no lede here</p>'), null);
});

test('draft -> sent pairs, the writer prompt block and the weekly diff report', async () => {
  const state = draftState();
  for (const edition of ['broadway', 'west-end']) await reconcileEdition({ edition, all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  const [bw] = ownerEditPairs(state, 'broadway');
  assert.equal(bw.subjectEdited, true);
  assert.equal(bw.ledeEdited, true);
  const [we] = ownerEditPairs(state, 'west-end');
  assert.equal(we.subjectEdited, true);
  assert.equal(we.ledeEdited, false, 'emphasis markers are not an edit');
  const block = ownerEditsPromptBlock(ownerEditPairs(state, 'broadway'));
  assert.match(block, /Draft subject: Seven Guitars at 86\/100/);
  assert.match(block, /Owner sent: +It's A Wonderful Life opens/);
  assert.match(block, /never copy their shows, numbers or facts/);
  assert.equal(ownerEditsPromptBlock([{ weekStart: 'x', subjectEdited: false, ledeEdited: false }]), '', 'unedited weeks add nothing');
  assert.match(editDiffReport(ownerEditPairs(state, 'west-end'), 'west-end'), /subject edited 1, opening edited 0/);
  // writerSubject (what the writer wrote before an owner edit it picked up) is the draft.
  const unfrozen = { issues: [{ weekStart: '2026-11-23', edition: 'broadway', sentSubject: 'Sent', subject: 'Owner swapped in the draft', ai: { subject: 'Owner swapped in the draft', writerSubject: 'Writer original' } }] };
  assert.equal(ownerEditPairs(unfrozen, 'broadway')[0].draftSubject, 'Writer original');
});

test('a rebuild of a sent week keeps the sent copy', () => {
  const prev = {}; recordSentCopy(prev, { subject: 'S', lede: 'L', broadcastId: 'b' });
  const next = carrySentFields(prev, { weekStart: '2026-11-23', featuredShowIds: [] });
  assert.equal(next.sentSubject, 'S');
  assert.equal(next.sentLede, 'L');
});

const facts = {
  edition: 'west-end',
  lines: ['The email covers Monday, Nov 2 to Sunday, Nov 8.', 'Opening: The Bridge, Off West End, play at Bush Theatre, opened this week, on Tuesday, Nov 3. Critic Score 76/100 from 25 critics.'],
  knownTitles: ['The Bridge'],
  titles: [{ id: 'b', slug: 'b', title: 'The Bridge' }],
};

test('writeSubject puts the owner edits in the writer prompt; none when empty', async () => {
  const prompts = [];
  await writeSubject(facts, { ownerEdits: '\nOWNER-EDITS-BLOCK\n', deps: { writer: async (p) => { prompts.push(p); return { candidates: [] }; } } });
  assert.ok(prompts.length && prompts.every(p => p.includes('OWNER-EDITS-BLOCK')));
  assert.doesNotMatch(writerPrompt(buildPool(facts)), /owner edited these/i);
});

test('generate.mjs marks the lede, carries sent fields and passes owner edits', () => {
  const src = fs.readFileSync(path.join(__dirname, 'generate.mjs'), 'utf8');
  assert.match(src, /<!-- LEDE_START -->\$\{ledeHtml\}<!-- LEDE_END -->/);
  assert.match(src, /carrySentFields\(_prevIssue,/);
  assert.match(src, /ownerEdits: _ownerEdits/);
  assert.match(src, /_e\.draftLede = /);
  assert.match(src, /writerSubject: _ai\.writerSubject/);
});

test('a rebuild after the send never shows up as an owner edit (draft side frozen at send)', async () => {
  const state = draftState();
  await reconcileEdition({ edition: 'broadway', all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  const bw = state.issues[0];
  assert.equal(bw.sentDraftSubject, 'Seven Guitars at 86/100 from 20 critics, one of 3 openings');
  // generate.mjs later rewrites the week with the sent subject as its draft.
  bw.subject = bw.ai.subject = bw.sentSubject; bw.ai.writerSubject = bw.sentSubject;
  await reconcileEdition({ edition: 'broadway', all: fixture.list, getFull, state, slugToId, doFix: true, ...quiet });
  const [p] = ownerEditPairs(state, 'broadway');
  assert.equal(p.draftSubject, 'Seven Guitars at 86/100 from 20 critics, one of 3 openings');
  assert.equal(p.subjectEdited, true);
});

test('an opening the sent email did not yield is unknown, never "sent as drafted"', () => {
  const state = { issues: [{ weekStart: '2026-11-23', edition: 'broadway', subject: 'Same', sentSubject: 'Same', draftLede: 'Draft text.' }] };
  const [p] = ownerEditPairs(state, 'broadway');
  assert.equal(p.ledeEdited, null);
  const r = editDiffReport([p], 'broadway');
  assert.match(r, /opening not captured/);
  assert.doesNotMatch(r, /sent as drafted/);
  assert.equal(ownerEditsPromptBlock([p]), '');
});

test('the ledger merge keeps the send record when our side of the issue wins', () => {
  const { mergeNewsletterState } = require_('../lib/merge-newsletter-state.js');
  const base = { issues: [{ weekStart: '2026-11-23', edition: 'broadway', featuredShowIds: ['a'] }] };
  const theirs = { issues: [{ weekStart: '2026-11-23', edition: 'broadway', featuredShowIds: ['a'], sentSubject: 'Sent', sentLede: 'L', sentDraftSubject: 'D' }] };
  const ours = { issues: [{ weekStart: '2026-11-23', edition: 'broadway', featuredShowIds: ['a', 'b'] }] };
  const out = mergeNewsletterState(ours, theirs, base);
  const merged = (out.merged || out).issues[0];
  assert.deepEqual(merged.featuredShowIds, ['a', 'b']);
  assert.equal(merged.sentSubject, 'Sent');
  assert.equal(merged.sentDraftSubject, 'D');
});

test('markup in the draft lede is not an edit', () => {
  const state = { issues: [{ weekStart: '2026-11-23', edition: 'west-end', sentSubject: 'S', subject: 'S', draftLede: 'A busy week. <em>The Afronauts</em> opens at 61/100 &amp; more.', sentLede: 'A busy week. The Afronauts opens at 61/100 & more.' }] };
  assert.equal(ownerEditPairs(state, 'west-end')[0].ledeEdited, false);
});

test('an owner opening kept through a refresh still counts as an edit for the writer', () => {
  const st = { issues: [{ weekStart: '2026-12-21', edition: 'broadway', subject: 'S', sentSubject: 'S', draftLede: 'Tom wrote this.', writerLede: 'The writer wrote that.', sentLede: 'Tom wrote this.' }] };
  const [p] = ownerEditPairs(st, 'broadway');
  assert.equal(p.ledeEdited, true);
  assert.equal(p.draftLede, 'The writer wrote that.');
});
