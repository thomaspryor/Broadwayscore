import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { selectParkedIssues } = require('./parked-feedback.js');
const { cardOptsFromIssue, mayStartNow, fileCardForIssue, START_NOW_PER_DAY } = require('./feedback-card-filer.js');
const { buildEscalationCard } = require('./plan-refusal-escalation.js');
const cardFor = (issue, extra = {}) => ({ description: buildEscalationCard({ ...cardOptsFromIssue(issue), ...extra }).notes });
const { evaluateVerifiability } = require('./verify-gate.js');

const now = Date.parse('2026-11-19T15:00:00Z');
const base = { state: 'open', number: 1192, title: 'Content request needs review: User is offering cast list data for Dirty Dancing', created_at: '2026-11-18T01:48:50Z', labels: [{ name: 'feedback-digest' }, { name: 'needs-review' }] };

describe('parked feedback -> card selection (#1192)', () => {
  it('selects an open parked feedback issue with no card', () => {
    assert.deepEqual(selectParkedIssues([base], now).map((i) => i.number), [1192]);
  });
  it('skips issues already carded, closed, too new, PRs, or not from the feedback pipeline', () => {
    const cases = [
      { ...base, labels: [...base.labels, { name: 'carded' }] },
      { ...base, state: 'closed' },
      { ...base, created_at: '2026-11-19T14:30:00Z' },
      { ...base, pull_request: {} },
      { ...base, title: 'Some other review item', labels: [{ name: 'needs-review' }] },
    ];
    assert.equal(selectParkedIssues(cases, now).length, 0);
  });
  // BRO-10023: #965 and #809 sat open for months labelled not-a-bug, because
  // only needs-review was ever read here.
  it('selects a bug report the auto-fixer left open, whatever it labelled it', () => {
    for (const extra of [[], ['not-a-bug'], ['needs-manual-review'], ['auto-fixed', 'needs-manual-review']]) {
      const bug = { ...base, number: 965, title: 'Bug Diagnosis: score', labels: ['bug-diagnosis', ...extra].map((name) => ({ name })) };
      assert.equal(selectParkedIssues([bug], now).length, 1, extra.join());
      assert.equal(selectParkedIssues([{ ...bug, labels: [...bug.labels, { name: 'carded' }] }], now).length, 0);
    }
  });
  it('keeps spam-flagged digests (they can hide a real request)', () => {
    const spam = { ...base, number: 1083, title: 'Feedback Needs Review (spam-flagged) - 2026-10-15', labels: [{ name: 'needs-review' }] };
    assert.equal(selectParkedIssues([spam], now).length, 1);
    assert.match(cardFor(spam).description, /spam filter/);
  });
});

describe('parked feedback card', () => {
  const card = cardFor(base);
  it('links the issue and carries a VERIFY the Done gate accepts', () => {
    assert.match(card.description, /issues\/1192/);
    const v = evaluateVerifiability(card.description, []);
    assert.equal(v.cmd, 'node scripts/check-review-item-resolved.js --report-closed=1192');
  });
  it('never carries reader contact details', () => {
    assert.doesNotMatch(card.description, /@/);
  });
});

describe('one card per report, and a worker starts on it (BRO-10023)', () => {
  const fake = ({ createFails = 0 } = {}) => {
    const seen = { linear: [], api: [], wakes: [] };
    return {
      seen,
      now,
      run: (args) => {
        seen.linear.push(args);
        if (args[0] === 'find') return 'null';
        if (createFails-- > 0) { const e = new Error('no'); e.status = 2; throw e; }
        return 'https://linear.app/x/issue/BRO-7/x';
      },
      api: async (method, p, body) => { seen.api.push([method, p, body]); return {}; },
      wake: async (o) => { seen.wakes.push(o); return { requested: true }; },
    };
  };
  const notesOf = (seen) => seen.linear.filter((a) => a[0] === 'create').map((a) => a.join('\n'));

  it('files a START-NOW card, labels the issue and wakes a worker', async () => {
    const d = fake();
    const res = await fileCardForIssue(base, d);
    assert.deepEqual([res.status, res.identifier, res.startNow], ['filed', 'BRO-7', true]);
    assert.match(notesOf(d.seen)[0], /^START-NOW: /m);
    assert.match(notesOf(d.seen)[0], /^START-NOW-READY: /m);
    assert.deepEqual(d.seen.api[0][2], { labels: ['carded'] });
    assert.equal(d.seen.wakes.length, 1);
  });
  it('a refused START-NOW card is refiled as a plain one, not lost', async () => {
    const d = fake({ createFails: 1 });
    assert.equal((await fileCardForIssue(base, d)).status, 'filed');
    assert.equal(notesOf(d.seen).length, 2);
    assert.doesNotMatch(notesOf(d.seen)[1], /START-NOW/);
    assert.equal(d.seen.wakes.length, 0);
  });
  it('when the board refuses both, the issue is not labelled, so the next sweep retries', async () => {
    const d = fake({ createFails: 9 });
    assert.equal((await fileCardForIssue(base, d)).status, 'failed');
    assert.equal(d.seen.api.length, 0);
  });
  it('a report reopened after its outcome email is taken again; one still being worked on is not', () => {
    const again = { ...base, state_reason: 'reopened', labels: [...base.labels, { name: 'carded' }, { name: 'reply-drafted' }] };
    assert.equal(selectParkedIssues([again], now).length, 1);
    assert.equal(selectParkedIssues([{ ...again, labels: [...base.labels, { name: 'carded' }] }], now).length, 0);
  });
  it('skips a carded issue', async () => {
    const d = fake();
    assert.equal((await fileCardForIssue({ ...base, labels: [{ name: 'carded' }] }, d)).status, 'carded');
    assert.equal(d.seen.linear.length, 0);
  });
  it('spam batches, old reports and a flood go to the normal queue', () => {
    assert.equal(mayStartNow(base, { now }), true);
    assert.equal(mayStartNow(base, { now, spam: true }), false);
    assert.equal(mayStartNow(base, { now, cardedLastDay: START_NOW_PER_DAY }), false);
    assert.equal(mayStartNow({ created_at: '2026-10-01T00:00:00Z' }, { now }), false);
  });
  it('tells the worker to close with a reason and never to email anyone or refuse on scope', () => {
    const d = cardFor(base, { contentRequest: true }).description;
    assert.match(d, /Never email the reader or the owner/);
    assert.match(d, /UK and other tours included/);
  });
});
