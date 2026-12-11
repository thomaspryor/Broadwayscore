// BRO-9217 class guard: the press-night grade must agree with the missed-broadcasts tracker on whether an
// opening-night draft is owed. Six "Opening night miss" cards in a month were each a gap between the two
// (readiness floor, Reddit, roundup coverage, transfer runs). The grade now asks the tracker's own answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { gradeEmails } = require('./lib/press-night-digest.js');
const { draftOwedReader } = require('./lib/missed-broadcasts.js');
const { evaluateBroadcastReadiness } = require('./lib/broadcast-readiness.js');

const NOW = Date.parse('2026-11-27T15:00:00Z'); // past the 10am deadline, 4 days after opening
const mkShow = (id) => ({ id, title: id, category: 'west-end', status: 'open', openingDate: '2026-11-23' });
const reviewsFor = (id, n) => Array.from({ length: n }, (_, i) => ({ showId: id, assignedScore: 70, outlet: `o${i}` }));
const shows = [mkShow('covered-show'), mkShow('uncovered-show')];
const reviews = [...reviewsFor('covered-show', 14), ...reviewsFor('uncovered-show', 14)];
const issues = [{ edition: 'west-end', weekStart: '2026-11-23', featuredShowIds: ['covered-show'] }];

const grade = (show, readOwed) => gradeEmails({
  show, sentShows: {}, readNumbers: () => ({ score: 70, reviewCount: 14 }),
  readReadiness: (id, m) => evaluateBroadcastReadiness(reviews.filter((r) => r.showId === id), m),
  readOwed, nowMs: NOW,
}).filter((e) => e.kind === 'broadcast');

test('owed reader: round-up-covered show owes no draft, uncovered one does', () => {
  const owed = draftOwedReader({ shows, sentShows: {}, reviews, now: NOW, newsletterIssues: issues });
  assert.equal(owed('covered-show').owed, false);
  assert.equal(owed('uncovered-show').owed, true);
});

test('grade: a round-up-covered show is no miss; the uncovered show still is', () => {
  const owed = draftOwedReader({ shows, sentShows: {}, reviews, now: NOW, newsletterIssues: issues });
  assert.equal(grade(shows[0], owed)[0].status, 'ok');
  assert.equal(grade(shows[1], owed)[0].status, 'miss');
});

test('grade without a reader keeps the old behaviour (a miss) so the guard is the wiring, not a default', () => {
  assert.equal(grade(shows[0], null)[0].status, 'miss');
});

test('producer wires readOwed into the grade (a loadInputs that drops it re-opens the class)', () => {
  const src = require('node:fs').readFileSync(new URL('./produce-press-night-digest-snapshot.js', import.meta.url), 'utf8');
  assert.match(src, /readReadiness, readOwed \}/);
  assert.match(require('node:fs').readFileSync(new URL('./lib/press-night-digest.js', import.meta.url), 'utf8'), /readOwed, nowMs \}\);\n\s+const \{ verdict, line, misses \}/);
});
