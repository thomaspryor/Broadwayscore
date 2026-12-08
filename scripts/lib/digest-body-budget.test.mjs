// BRO-7075: the morning digest body must stay phone-short on a heavy Monday.
// 2026-12-07 (30 decisions, 11 openings) sent 11,100 readable characters: every
// decision card in full and every opening listed. This pins the cap.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildHtmlParts } = require('../send-morning-digest.js');
const { assertBodyInvariants, bodyVisibleChars, BODY_TEXT_BUDGET } = require('./digest-content-invariants.js');

const MONDAY = new Date('2026-12-07T13:00:00Z');
const why = 'it spends paid search credits, and the exact cost has not been estimated yet, so only you can say yes to it.';
const decisionItem = (i) => ({
  identifier: `BRO-${9000 + i}`,
  title: `Decision ${i}: should we run the corpus-wide label sweep for batch ${i}?`,
  url: `https://linear.app/x/issue/BRO-${9000 + i}`,
  ageDays: 0,
  decision: {
    question: `Should we spend search credits to check the revival and show-type labels on batch ${i} of roughly 2,800 shows?`,
    why,
    options: [
      { key: 'A', name: 'check all shows', upside: 'every label on the site gets verified', downside: 'costs about 2,800 paid searches' },
      { key: 'B', name: 'open and recent shows first', upside: 'covers what visitors see for a fraction of the cost', downside: 'older shows stay unchecked for now' },
    ],
    recommendation: 'Option B, then decide on the older shows once we see how many labels were wrong.',
    defaultLine: 'nothing runs and no money is spent.',
  },
});
const grade = (i, verdict) => ({
  showId: `show-${i}`, title: `Opening Show Number ${i}`, category: i % 2 ? 'off-west-end' : 'broadway',
  openingDate: `2026-12-0${(i % 6) + 1}`, live: 10 + i, known: 12 + i, verdict, windowClosed: false,
  signals: verdict === 'needed-hands' ? [{ cause: 'wrong-production', outlet: 'telegraph' }] : [],
});

function heavySections() {
  const grades = Array.from({ length: 14 }, (_, i) => grade(i, i % 4 === 0 ? 'needed-hands' : 'on-its-own'));
  return {
    needsYou: { generatedAt: MONDAY.toISOString(), bannerText: '10 waiting', items: Array.from({ length: 10 }, (_, i) => decisionItem(i)), moreCount: 20 },
    awaitingOwner: { generatedAt: MONDAY.toISOString(), bannerText: '5 items waiting on your approval', items: Array.from({ length: 5 }, (_, i) => decisionItem(20 + i)), moreCount: 0 },
    openingGrades: { generatedAt: MONDAY.toISOString(), from: '2026-11-23', to: '2026-12-07', grades },
  };
}

test('heavy Monday: body stays under the readable-text budget and passes body invariants', () => {
  const parts = buildHtmlParts({ sections: heavySections(), now: MONDAY });
  const chars = bodyVisibleChars(parts.body);
  assert.ok(chars <= BODY_TEXT_BUDGET, `body is ${chars} readable chars, budget ${BODY_TEXT_BUDGET}`);
  assert.deepEqual(assertBodyInvariants(parts.body).violations, []);
});

test('at most 3 decision cards render in full per block; the rest are one line with Open', () => {
  const parts = buildHtmlParts({ sections: heavySections(), now: MONDAY });
  const fullCards = (parts.body.match(/Why it is yours:/g) || []).length;
  assert.equal(fullCards, 6, `3 needs-you + 3 approvals in full, got ${fullCards}`);
  // Every decision still reaches the body (as a compact row), none silently dropped.
  for (let i = 0; i < 10; i += 1) assert.ok(parts.body.includes(`BRO-${9000 + i}`), `BRO-${9000 + i} missing from body`);
});

test('openings: body names only the ones that needed a person; the attachment lists every opening', () => {
  const parts = buildHtmlParts({ sections: heavySections(), now: MONDAY });
  assert.ok(parts.body.includes('Opening Show Number 0'), 'a needed-hands opening is in the body');
  assert.ok(!parts.body.includes('Opening Show Number 1 '), 'a clean opening is not in the body');
  assert.match(parts.body, /more openings?.*attached report/);
  assert.ok(parts.report, 'report attachment is built');
  for (const i of [1, 2, 3, 5]) assert.ok(parts.report.includes(`Opening Show Number ${i} `), `opening ${i} missing from the attachment`);
});

test('a body over budget is reported as an invariant violation', () => {
  const wall = `<p>${'word '.repeat(BODY_TEXT_BUDGET)}</p>`;
  const v = assertBodyInvariants(wall).violations;
  assert.ok(v.some((x) => /readable characters, over the/.test(x)), v.join('; '));
});
