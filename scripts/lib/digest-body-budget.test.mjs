// LIVE-DATA-LANE: requires send-morning-digest.js, which opens data/audit bot ledgers at load.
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

// RULE21 / BRO-9623: the earlier fixture omitted the board narrative added
// after the decision caps, so every section passed while the combined body grew.
test('heavy Monday plus board health and new shows keeps actions visible and full detail in the report', (t) => {
  const { summarizeBoardHealth } = require('./board-health-summary.js');
  const { CATEGORIES } = require('./board-categories.js');
  const { BOARD_TARGETS } = require('./board-numbers.js');
  const cards = CATEGORIES.map((c, i) => ({ category: c.key, createdAt: '2026-09-01T00:00:00Z', identifier: `BRO-${10000 + i}` }));
  const boardHealth = summarizeBoardHealth({
    report: { open: cards.length, cards, categories: CATEGORIES.map(c => ({ ...c, exclusive: 1 })) },
    flow: { created: 500, done: 700, canceled: 60 }, targets: BOARD_TARGETS, now: MONDAY,
  });
  const sections = heavySections();
  sections.newShowTypes = { items: [{
    title: 'A new pre-Broadway production', detail: 'Pre-Broadway', url: 'https://example.org/show',
    reddit: { subreddit: 'Broadway', title: 'New production announced', body: 'The new production has announced its cast, creative team and dates ahead of the planned Broadway transfer. '.repeat(35), url: 'https://example.org/post' },
  }] };
  sections.inboxCheck = { at: MONDAY.toISOString(), checked: { reports: 20 }, inboxChecked: true, problems: [], fixed: [], drafts: [], waiting: [{ from: 'Example sender', subject: 'A reply needs attention', age: '1 day', url: 'https://example.org/mail' }] };
  const parts = buildHtmlParts({ sections, boardHealth, now: MONDAY });
  t.diagnostic(`Combined body: ${bodyVisibleChars(parts.body)} readable characters`);
  assert.ok(bodyVisibleChars(parts.body) <= BODY_TEXT_BUDGET, `combined body has ${bodyVisibleChars(parts.body)} chars`);
  assert.deepEqual(assertBodyInvariants(parts.body).violations, []);
  assert.match(parts.body, /The cards, honestly/);
  assert.ok(parts.body.includes(boardHealth.headline));
  for (const sentence of boardHealth.sentences) assert.ok(parts.report.includes(sentence), 'full board wording remains in report');
  for (const id of ['BRO-9000', 'BRO-9007', 'BRO-9020']) assert.ok(parts.body.includes(id), `${id} remains visible`);
  assert.match(parts.body, /https:\/\/example.org\/mail/, 'inbox reply link stays visible');
  assert.match(parts.body, /A new pre-Broadway production/);
  assert.ok(parts.report.includes(sections.newShowTypes.items[0].reddit.body), 'full suggested post remains in report');
  const { stripAttachmentClaims } = require('../send-morning-digest.js');
  assert.doesNotMatch(stripAttachmentClaims(parts.body), /attached report|is attached to this email/);
});

test('at most 3 decision cards render in full per block; the rest are one line with Open', () => {
  const parts = buildHtmlParts({ sections: heavySections(), now: MONDAY });
  const fullCards = (parts.body.match(/Why it is yours:/g) || []).length;
  assert.equal(fullCards, 6, `3 needs-you + 3 approvals in full, got ${fullCards}`);
  // The first 8 reach the body (full or one line); the rest are counted, never silently dropped.
  for (let i = 0; i < 8; i += 1) assert.ok(parts.body.includes(`BRO-${9000 + i}`), `BRO-${9000 + i} missing from body`);
  assert.match(parts.body, /\+22 more waiting/);
});

test('long decision explanations compact only when necessary and retain full wording in the attachment', () => {
  const sections = heavySections();
  for (const block of [sections.needsYou, sections.awaitingOwner]) {
    block.items = block.items.map(it => ({ ...it, decision: { ...it.decision, why: why.repeat(15) } }));
  }
  const parts = buildHtmlParts({ sections, now: MONDAY });
  assert.ok(bodyVisibleChars(parts.body) <= BODY_TEXT_BUDGET);
  assert.match(parts.body, /BRO-9000/);
  assert.match(parts.body, /Chat with Claude/);
  assert.doesNotMatch(parts.body, /Why it is yours:/);
  assert.ok(parts.report.includes(why.repeat(15)), 'full explanation remains readable in report');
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

test('row cap: a 30-approval backlog shows 8 rows and folds the rest into "+N more waiting"', () => {
  const s = heavySections();
  s.awaitingOwner = { generatedAt: MONDAY.toISOString(), bannerText: '30 waiting', items: Array.from({ length: 30 }, (_, i) => decisionItem(100 + i)), moreCount: 0 };
  const parts = buildHtmlParts({ sections: s, now: MONDAY });
  assert.match(parts.body, /\+22 more waiting · <a href="https:\/\/claude\.ai\/code\/new\?repo=thomaspryor\/Broadwayscore&amp;q=[^"]*BRO-9108[^"]*"[^>]*>Chat with Claude about these</, 'BRO-9074: the folded ones get one Claude chat');
  assert.ok(!/>[^<]*BRO-9108/.test(parts.body), 'row 9 of the approvals is folded, not rendered');
  assert.ok(bodyVisibleChars(parts.body) <= BODY_TEXT_BUDGET);
});

test('compact rows open the card, and a link-less row keeps its question text', () => {
  const s = heavySections();
  s.needsYou.items = s.needsYou.items.map((it, i) => ({ ...it, cardUrl: `https://linear.app/x/card/${i}`, url: `https://broadwayscorecard.com/api/act?sig=${i}` }));
  s.needsYou.items.push({ title: 'cmux tab 4 needs you', detail: 'Should the scraper retry the Telegraph with cookies tonight?' });
  const parts = buildHtmlParts({ sections: s, now: MONDAY });
  assert.ok(parts.body.includes('https://linear.app/x/card/5'), 'compact row 6 links its card');
  assert.ok(!parts.body.includes('api/act?sig=5'), 'compact row 6 does not link the signed action');
  // the 11th needs-you item is past the 8-row cap, so check the context line on a direct render
  const { renderNamedDigestBlock } = require('./autonomous-email-render.js');
  const html = renderNamedDigestBlock('Decisions', { items: [{ title: 'cmux tab', detail: 'Should the scraper retry the Telegraph with cookies tonight?' }] }, { actionCards: true, maxFull: 0 });
  assert.match(html, /retry the Telegraph with cookies/);
});

test('openings: a failed opening outranks needed-hands ones for the 3 body rows; singular grammar', () => {
  const og = require('./opening-grade.js');
  const grades = [0, 1, 2, 3].map((i) => grade(i, 'needed-hands')).concat([{ ...grade(4, 'incomplete') }]);
  const html = og.renderOpeningGradesBlock({ from: '2026-11-23', to: '2026-12-07', grades }, { nowMs: MONDAY.getTime(), short: true });
  assert.ok(html.includes('Opening Show Number 4'), 'incomplete opening is shown');
  const one = og.renderOpeningGradesBlock({ from: '2026-11-23', to: '2026-12-07', grades: [grade(1, 'on-its-own')] }, { nowMs: MONDAY.getTime(), short: true });
  assert.match(one, /1 more opening, which ran on its own/);
});

test('attachment dropped: no line in the body still points at an attachment', () => {
  const { stripAttachmentClaims } = require('../send-morning-digest.js');
  const parts = buildHtmlParts({ sections: heavySections(), now: MONDAY });
  const out = stripAttachmentClaims(parts.body);
  assert.ok(!/attached report|is attached to this email/.test(out), 'an attachment claim survived');
});

test('a content-check failure in the Action files one fix card with a stable key (the ledger reaches no one there)', async () => {
  const { routeInvariantViolations } = require('../send-morning-digest.js');
  const calls = [];
  const fake = async (o) => { calls.push(o); return { delivered: true }; };
  await routeInvariantViolations({ violations: ['email body is 11140 readable characters, over the 8000 budget (x)'], subject: 's', routeAlertFn: fake });
  await routeInvariantViolations({ violations: ['email body is 9461 readable characters, over the 8000 budget (x)'], subject: 's', routeAlertFn: fake });
  await routeInvariantViolations({ violations: ['email body is 9461 readable characters, over the 8000 budget (x)', 'action URL is not https: http://a.b/c?sig=1'], subject: 's', routeAlertFn: fake });
  await routeInvariantViolations({ violations: ['action URL is not https: http://x.y/z?sig=2'], subject: 's', routeAlertFn: fake });
  await routeInvariantViolations({ violations: ['action URL is not https: http://q.r/s?sig=9'], subject: 's', routeAlertFn: fake });
  assert.equal(calls[3].conditionKey, calls[4].conditionKey, 'URLs do not change the key');
  calls.splice(2, 3);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].conditionKey, calls[1].conditionKey, 'different numbers, same kind, same card');
  assert.match(calls[0].conditionKey, /^digest-invariant:/);
  assert.equal(calls[0].disposition, 'auto');
  assert.equal(await routeInvariantViolations({ violations: [], subject: 's', routeAlertFn: fake }), null);
  const boom = async () => { throw new Error('linear down'); };
  assert.equal(await routeInvariantViolations({ violations: ['v'], subject: 's', routeAlertFn: boom }), null, 'never throws');
});
