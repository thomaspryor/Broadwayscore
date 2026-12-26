import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const inbox = require('../../scripts/lib/inbox-review.js');
const grade = require('../../scripts/lib/opening-grade.js');

test('a Broadway opening needing hands reaches the inbox panel and its card', () => {
  // Galileo's Daily News record was discovered automatically, then a person
  // copied the score from the fuller syndicated Tribune review.
  const show = { id: 'galileo-2026', title: 'Galileo', category: 'broadway', openingDate: '2026-12-06' };
  const file = { _file: 'galileo-2026/nydailynews--chris-jones.json', firstSeenAt: '2026-12-07T05:36:34.363Z', ingestOrigin: 'automated', humanReviewScore: 66 };
  const input = { show, files: [file], publishedReviews: [{ showId: show.id }], pressNight: { embargoAt: '2026-12-07T03:00:00.000Z' }, gapResult: { computedAt: '2026-12-16T09:00:00Z' }, missingCited: 0, nowMs: Date.parse('2026-12-16T10:00:00Z') };
  const opening = grade.gradeOpening(input);
  assert.equal(opening.verdict, 'needed-hands');
  assert.deepEqual(opening.signals.map(s => s.cause), ['scoring-by-hand']);
  const automated = grade.gradeOpening({ ...input, files: [{ ...file, humanReviewScore: null }] });
  assert.equal(automated.verdict, 'on-its-own');
  assert.match(grade.tallyLine(grade.summarize([automated]), 14), /Broadway 1 of 1/);
  const summary = grade.summarize([opening]);
  const line = grade.tallyLine(summary, 14);
  assert.match(line, /Broadway 0 of 1/);
  const email = { subject: 'Morning digest - Wed, Dec 16', body: line, at: Date.parse('2026-12-16T10:00:00Z') };
  assert.equal(inbox.isReport(email), true);
  assert.ok(inbox.buildIssuePrompt(email).includes(line));
  const [candidate] = inbox.parseIssues(JSON.stringify({ issues: [{ issue: 'One Broadway opening needed manual help', quote: line, area: 'site' }] }));
  assert.ok(inbox.buildVerifyPrompt(candidate, { subject: email.subject }).includes(line));
  const yes = inbox.parseVerify(JSON.stringify({ real: 'yes', title: 'Broadway opening needed help', topic: 'opening automation failure' }));
  const verdict = inbox.mergeVerify([yes, yes, { ...yes, real: false }]);
  assert.ok(verdict);
  const card = inbox.issueCardFor({ ...candidate, ...verdict, key: inbox.issueKey(verdict.topic), email });
  assert.ok(card.notes.includes(line));
  assert.match(card.notes, /manual help/);
});
