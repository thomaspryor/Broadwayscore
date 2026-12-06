// BRO-8804 / GH #1218: a reader asked for "Lear at the Yard theatre". The only
// Lear in the catalog was a closed Pitlochry production, and the router parked
// the ask as "already in catalog, nothing to add". A venue named in the message
// that is not the matched show's venue means a different production, so the ask
// is a missing show and must go to the add-show workflow with that venue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const R = require('../../scripts/lib/content-request-routing.js');

const PITLOCHRY_LEAR = {
  id: 'lear-pitlochry-festival-regional-2026',
  title: 'Lear',
  slug: 'lear-pitlochry-festival-regional-2026',
  venue: 'Pitlochry Festival Theatre, Pitlochry',
  city: 'pitlochry-uk',
  status: 'closed',
  category: 'regional',
  openingDate: '2026-07-10',
};

const MESSAGE = "I can't find a page for Lear at the Yard theatre, it opened recently";

test('venue hint reads "at the Yard theatre" (lowercase the and theatre)', () => {
  assert.match(String(R.extractVenueHint(MESSAGE)), /^(the )?Yard theatre$/i);
  assert.match(String(R.extractVenueHintFor('Lear', MESSAGE)), /^(the )?Yard theatre$/i);
});

test('#1218: a title match at another venue routes to missing-show with the venue hint', () => {
  const actions = R.planContentRequestActions({ message: MESSAGE, show: 'Lear', shows: [PITLOCHRY_LEAR] });
  assert.equal(actions.length, 1);
  assert.equal(actions[0].kind, 'missing-show', JSON.stringify(actions[0]));
  assert.equal(actions[0].workflow, R.WORKFLOW_ADD_SHOW);
  assert.match(actions[0].inputs.venue_hint, /Yard theatre/i);
});

test('the same venue as the catalog entry still counts as already in the catalog', () => {
  const actions = R.planContentRequestActions({
    message: 'Please add Lear at Pitlochry Festival Theatre',
    show: 'Lear',
    shows: [PITLOCHRY_LEAR],
  });
  assert.notEqual(actions[0].kind, 'missing-show', JSON.stringify(actions[0]));
});

test('no venue named keeps the old behaviour (not a missing show)', () => {
  const actions = R.planContentRequestActions({ message: 'Is Lear on here?', show: 'Lear', shows: [PITLOCHRY_LEAR] });
  assert.notEqual(actions[0].kind, 'missing-show', JSON.stringify(actions[0]));
});

test('phrases that are not venues give no hint', () => {
  assert.equal(R.extractVenueHint('Lear was great at the end of the day'), null);
  assert.equal(R.extractVenueHint('I cannot find Lear at the moment'), null);
});

test('namesAnotherProduction: only a closed show, and only a hint that reads as a venue', () => {
  const live = { ...PITLOCHRY_LEAR, status: 'open' };
  const yardShow = { id: 'x', title: 'X', venue: 'The Yard Theatre', status: 'closed' };
  // a running show is never "another production" (reviewers: TKTS booth, Saturday matinee)
  assert.equal(R.namesAnotherProduction('Donmar Warehouse', live, [live]), false);
  assert.equal(R.namesAnotherProduction('the Yard theatre', live, [live, yardShow]), false);
  // closed show: a venue noun or a catalog venue counts; booth and matinee words do not
  assert.equal(R.namesAnotherProduction('the Yard theatre', PITLOCHRY_LEAR, [PITLOCHRY_LEAR]), true);
  assert.equal(R.namesAnotherProduction('the Yard', PITLOCHRY_LEAR, [PITLOCHRY_LEAR, yardShow]), true);
  assert.equal(R.namesAnotherProduction('the TKTS booth', PITLOCHRY_LEAR, [PITLOCHRY_LEAR, yardShow]), false);
  assert.equal(R.namesAnotherProduction('Saturday matinee', PITLOCHRY_LEAR, [PITLOCHRY_LEAR]), false);
  // generic words only, or the same venue: no
  assert.equal(R.namesAnotherProduction('the West End', PITLOCHRY_LEAR, [PITLOCHRY_LEAR]), false);
  assert.equal(R.namesAnotherProduction('Pitlochry', PITLOCHRY_LEAR, [PITLOCHRY_LEAR]), false);
});

test('a running show named at a booth or a matinee stays in the catalog (no duplicate add)', () => {
  const live = { ...PITLOCHRY_LEAR, status: 'open' };
  for (const message of ['Please add Lear at the TKTS booth', 'Please add Lear at Saturday matinee', 'Lear at the Yard theatre is missing']) {
    const a = R.planContentRequestActions({ message, show: 'Lear', shows: [live] });
    assert.notEqual(a[0].kind, 'missing-show', `${message}: ${JSON.stringify(a[0])}`);
  }
});

// ── the proposal email (BRO-8804: owner said the #1218 email was useless) ──
const P = require('../../scripts/lib/feedback-proposal.js');
const { verifyDispatchSignature } = require('../../scripts/lib/dispatch-link.js');

const SUMMARY = "User reports that 'Lear' at the Yard Theatre (opened recently as of December 2026) is missing from the site. This is a request to add a missing show entry.";

test('no reader email: no reply draft section at all', () => {
  const reply = P.buildReaderReplyDraft({ reader: { show: 'Lear' }, show: 'Lear', url: null });
  const { html, text } = P.buildProposalEmail({
    issueNumber: 1218, reader: { show: 'Lear', message: 'x' }, alreadyFixed: false,
    plan: { summary: 'No automatic fix was possible.', steps: [], riskLevel: 'n/a' }, scan: { ran: false, findings: [] }, reply,
  });
  assert.doesNotMatch(html, /Reply to the reader|No reader email/);
  assert.doesNotMatch(text, /Reply draft/);
  assert.doesNotMatch(html, /Risk: n\/a/);
});

test('reader email given: reply draft still shown', () => {
  const reply = P.buildReaderReplyDraft({ reader: { show: 'Lear', email: 'r@example.com' }, show: 'Lear', url: null });
  const { html } = P.buildProposalEmail({
    issueNumber: 1218, reader: { show: 'Lear', email: 'r@example.com' }, alreadyFixed: false,
    plan: { summary: 's', steps: [], riskLevel: 'Low' }, scan: { ran: false, findings: [] }, reply,
  });
  assert.match(html, /Reply to the reader/);
  assert.match(html, /Open draft to reader/);
});

test('no automatic plan: a signed Start a fix session button for this report', () => {
  const secret = 'test-secret';
  const url = P.buildStartFixUrl({ issueNumber: 1218, summary: SUMMARY, secret, now: Date.parse('2026-12-05T00:00:00Z') });
  const q = new URL(url).searchParams;
  assert.equal(q.get('action'), 'dispatch');
  assert.equal(q.get('conditionKey'), 'reader-feedback-fix-1218');
  assert.match(q.get('title'), /^Feedback #1218: /);
  assert.ok(verifyDispatchSignature({ conditionKey: q.get('conditionKey'), title: q.get('title'), description: q.get('description') || '', exp: q.get('exp'), secret, sig: q.get('sig') }));
  const { html, text } = P.buildProposalEmail({
    issueNumber: 1218, reader: { show: 'Lear' }, alreadyFixed: false, startFixUrl: url,
    plan: { summary: 'No automatic fix was possible.', steps: [], riskLevel: 'n/a' }, scan: { ran: false, findings: [] }, reply: {},
  });
  assert.match(html, /Start a fix session/);
  assert.match(text, /Start a fix session: https:/);
  assert.equal(P.buildStartFixUrl({ issueNumber: 1218, summary: SUMMARY, secret: '' }), null);
});

test('clipWords never cuts mid-word', () => {
  const out = P.clipWords('a completely different venue and production entirely', 25);
  assert.ok(out.length <= 25, out);
  assert.match(out, /^a completely different…$/);
  assert.equal(P.clipWords('short', 25), 'short');
});

// ── the tap: the card it files, the worker that picks it, the auto card it dedupes against ──
const D = require('../../src/lib/linear-dispatch-issue.js');
const { evaluateVerifiability } = require('../../scripts/lib/verify-gate.js');
const W = require('../../scripts/lib/cloud-worker-pick.js');
const E = require('../../scripts/lib/plan-refusal-escalation.js');

const KEY = 'reader-feedback-fix-1218';
const VERIFY_CMD = 'node scripts/check-review-item-resolved.js --issue-closed=1218';

test('the tapped card checks the GitHub issue is closed (an alert-ledger check could never pass)', () => {
  assert.equal(D.acceptanceCommand(KEY), VERIFY_CMD);
  assert.equal(D.readerFeedbackIssueNumber('reader-feedback-fix-12x'), null);
  assert.equal(D.readerFeedbackIssueNumber('gap:x'), null);
  const card = D.buildDispatchIssue({ conditionKey: KEY, title: 'Feedback #1218: Lear at the Yard', description: SUMMARY });
  assert.equal(card.title, 'Feedback #1218: Lear at the Yard');
  assert.equal(card.priority, 2);
  const v = evaluateVerifiability(card.description, []);
  assert.equal(v.armed, true, JSON.stringify(v));
  assert.equal(v.cmd, VERIFY_CMD);
  assert.match(card.description, /^START-NOW: /m);
  assert.match(card.description, /^START-NOW-READY: /m);
  assert.equal(D.hasConditionAnchor(card.description, KEY), true);
  // other keys keep the old card shape, with no START-NOW
  assert.doesNotMatch(D.buildDispatchIssue({ conditionKey: 'gap:x:y', title: 't', description: '' }).description, /START-NOW/);
});

const NOW = Date.parse('2026-12-05T12:00:00Z');
const justFiled = (description) => ({
  identifier: 'BRO-9000', title: 't', priority: 2, description,
  state: { name: 'Todo', type: 'unstarted' },
  createdAt: new Date(NOW - 30_000).toISOString(), updatedAt: new Date(NOW - 30_000).toISOString(),
});

test('a READY start-now card is picked straight away; an ordinary start-now card still waits', () => {
  const ready = justFiled(D.buildDispatchIssue({ conditionKey: KEY, title: 'Feedback #1218: Lear', description: SUMMARY }).description);
  assert.equal(W.isStartNow(ready, NOW), true);
  assert.equal(W.skipReason(ready, NOW), null);
  const notReady = justFiled(ready.description.replace(/^START-NOW-READY:.*$/m, ''));
  assert.equal(W.isStartNow(notReady, NOW), false);
  assert.equal(W.skipReason(notReady, NOW), 'recent-activity');
  // a READY line copied onto some other card does not skip the grace
  const copied = justFiled(`START-NOW: x\nSTART-NOW-READY: x\n${'`node --test tests/unit/x.test.mjs`'} passes`);
  assert.equal(W.isStartNow(copied, NOW), false);
});

test('the auto-filed feedback card carries the tap anchor, so a tap finds it instead of filing a twin', () => {
  const card = E.buildEscalationCard({ issueNumber: 1218, planState: 'refused', planReason: 'r' });
  assert.equal(D.hasConditionAnchor(card.notes, P.startFixConditionKey(1218)), true);
  assert.equal(P.startFixConditionKey(1218), KEY);
});

test('once both Lears are listed, the named venue picks the Yard one instead of parking as ambiguous', () => {
  const yard = { id: 'lear-off-west-end-2026', title: 'Lear', slug: 'lear-off-west-end-2026', venue: 'The Yard Theatre', status: 'open', category: 'off-west-end', openingDate: '2026-12-01' };
  const actions = R.planContentRequestActions({ message: MESSAGE, show: 'Lear', shows: [PITLOCHRY_LEAR, yard] });
  assert.equal(actions.length, 1);
  assert.notEqual(actions[0].kind, 'missing-show', JSON.stringify(actions[0]));
  assert.doesNotMatch(String(actions[0].reason || ''), /ambiguous/, JSON.stringify(actions[0]));
  // a production the reader rules out is never picked, whichever order the venues come in
  for (const msg of ['Lear, not the one at Pitlochry, at the Yard theatre is missing', 'Lear at the Yard theatre, not the one at Pitlochry']) {
    const a = R.planContentRequestActions({ message: msg, show: 'Lear', shows: [PITLOCHRY_LEAR, yard] });
    assert.match(String(a[0].reason || ''), /ambiguous/, `${msg}: ${JSON.stringify(a[0])}`);
  }
  // no venue named: still ambiguous (skip, don't guess)
  const plain = R.planContentRequestActions({ message: 'Is Lear on here?', show: 'Lear', shows: [PITLOCHRY_LEAR, yard] });
  assert.match(String(plain[0].reason || ''), /ambiguous/);
});
