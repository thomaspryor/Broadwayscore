// BRO-7578: the owner got a decision email about two iPhone design rounds with no
// picture and no visible link, so they could not tell what they were approving.
// These pin: mockup links (from the card or the cards it names) and the card link
// sit above every answer button, and a look-and-feel question with nothing to look
// at is held back instead of emailed blind.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { buildDecisionEmail, pictureHold } = require('./owner-decision-email.js');

const CANVAS = 'https://claude.ai/artifact/DNuC3f3GhMtFkgQnxaChos';
// The real BRO-7562 text (shortened): no link of its own, names BRO-6213 and BRO-6176.
const QUESTION = 'Do you want the two iPhone design rounds (BRO-6213 compact Upcoming/tab order, BRO-6176 ideas from the inspiration app) built, or dropped?';
const DESC = `DECISION NEEDED: ${QUESTION}\n\nOption A: build both design rounds. Option B: drop them. Recommendation: A for BRO-6213.\n\n## Acceptance criteria\n\nVERIFY: owner-judgment`;
// BRO-6213 as Linear stores it: the canvas as [url](<url>).
const RELATED = [`Published to canvas [${CANVAS}](<${CANVAS}>).`];
const decision = { identifier: 'BRO-7562', title: 'iPhone app batch round 2', url: 'https://linear.app/broadway-scorecard/issue/BRO-7562/x', question: QUESTION };
const secret = 'test-secret';

test('mockups from a named card and the card link appear above the answer buttons', () => {
  const { html } = buildDecisionEmail({ decision, description: DESC, related: RELATED, secret, now: 0 });
  const mock = html.indexOf(`href="${CANVAS}"`);
  const card = html.indexOf(`href="${decision.url}"`);
  const firstAnswer = html.indexOf('/api/owner-decision?t=');
  assert.ok(mock > 0, 'the canvas link is in the email');
  assert.match(html, /See the mockups/);
  assert.ok(card > 0 && card < firstAnswer, 'card link sits above the first answer button');
  assert.ok(mock < firstAnswer, 'mockups sit above the first answer button');
});

test('no mockups found: the card link still sits above the buttons', () => {
  const { html } = buildDecisionEmail({ decision, description: DESC, secret, now: 0 });
  assert.doesNotMatch(html, /See the mockups/);
  assert.ok(html.indexOf(`href="${decision.url}"`) < html.indexOf('/api/owner-decision?t='));
});

test('a design question with nothing to look at is held; a link on a named card releases it', () => {
  assert.match(pictureHold({ question: QUESTION, description: DESC }), /no screenshot/);
  assert.equal(pictureHold({ question: QUESTION, description: DESC, related: RELATED }), null);
  assert.equal(pictureHold({ question: QUESTION, description: `${DESC}\n${CANVAS}` }), null);
});

test('a question that is not about looks is never held for a picture', () => {
  assert.equal(pictureHold({ question: 'Should we rescore 400 reviews with the new prompt?', description: 'DECISION NEEDED: Should we rescore 400 reviews with the new prompt?' }), null);
  assert.equal(pictureHold({ question: 'Do you want the Resend plan upgraded to $20 a month?', description: 'x' }), null);
});

test('a held design question is emailed anyway a day after the card was asked for a picture', () => {
  const now = Date.parse('2026-11-16T12:00:00Z');
  assert.match(pictureHold({ question: QUESTION, description: DESC, askedAt: '2026-11-16T01:00:00Z', now }), /no screenshot/);
  assert.equal(pictureHold({ question: QUESTION, description: DESC, askedAt: '2026-11-15T10:00:00Z', now }), null);
});

test('ordinary words like "look into" or "screen" do not mark a question as visual', () => {
  for (const q of ['Should we look into the Resend bounce rate?', 'Can I screen out roundup reviews before scoring?', 'Is the new scraper worth a look?']) {
    assert.equal(pictureHold({ question: q, description: 'x' }), null, q);
  }
  for (const q of ['Which layout should the Upcoming tab use?', 'Does the badge look right in the corner?', 'Approve the icon colors?']) {
    assert.match(pictureHold({ question: q, description: 'x' }), /no screenshot/, q);
  }
});

test('published, code and escaped mockup links are all found whole, and only the first 4 named cards count', () => {
  const { mockupLinks, relatedCardIds } = require('../../src/lib/owner-decision-link.js');
  assert.deepEqual(mockupLinks('see https://claude.ai/public/artifacts/0a1b2c3d-4e5f-6789-abcd-ef0123456789 now'), ['https://claude.ai/public/artifacts/0a1b2c3d-4e5f-6789-abcd-ef0123456789']);
  assert.deepEqual(mockupLinks('https://claude.ai/artifact/abc\\_defghij'), ['https://claude.ai/artifact/abc_defghij']);
  assert.deepEqual(mockupLinks('https://claude.ai/code/artifact/1234567890'), ['https://claude.ai/code/artifact/1234567890']);
  assert.deepEqual(relatedCardIds('BRO-1 BRO-2 BRO-9 BRO-3 BRO-4 BRO-5', 'BRO-9'), ['BRO-1', 'BRO-2', 'BRO-3', 'BRO-4']);
});

test('the mockups link is styled apart from the answer buttons', () => {
  const html = buildDecisionEmail({ decision: { identifier: 'BRO-7562', title: 't', url: 'https://linear.app/x/issue/BRO-7562', question: QUESTION }, description: `${DESC}\n${CANVAS}`, secret: 's' }).html;
  assert.match(html, /See the mockups <span[^>]*>\(opens a picture\)<\/span>/);
});

test('questions show no card ids or link markup to the owner', () => {
  const { displayQuestion } = require('../../src/lib/owner-decision-link.js');
  assert.equal(displayQuestion("Should the iPhone app's round 4 design ([BRO-6213](https://linear.app/x/issue/BRO-6213/ios-y)) be built?"), "Should the iPhone app's round 4 design be built?");
  assert.equal(displayQuestion('Do you want the rounds (BRO-6213 compact Upcoming, BRO-6176 ideas) built?'), 'Do you want the rounds (compact Upcoming, ideas) built?');
  assert.equal(displayQuestion('Use the [new layout](<https://example.com/a>) here? (ref 0123456789abcdef0123456789abcdef)'), 'Use the new layout here?');
  assert.equal(displayQuestion('Upgrade Resend to $20 a month?'), 'Upgrade Resend to $20 a month?');
});

test('the About line shows no card ids', () => {
  const html = buildDecisionEmail({ decision: { identifier: 'BRO-7562', title: 'iPhone app batch round 2: 5 of the 16 app-repo cards from BRO-6869 are still Todo', url: 'https://linear.app/x/issue/BRO-7562', question: QUESTION }, description: DESC, secret: 's' }).html;
  assert.match(html, /About: iPhone app batch round 2: 5 of the 16 app-repo cards from are still Todo/);
  assert.doesNotMatch(html, /About:[^<]*BRO-/);
});

test('owner-facing decision pages never print a card id as text', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..', '..');
  for (const f of ['src/app/api/owner-decision/route.ts', 'src/app/api/owner-decision/list/route.ts', 'scripts/lib/owner-decision-email.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert.doesNotMatch(src, /\$\{esc\([^)]*\.identifier\)\}/, `${f} prints a card id`);
    assert.doesNotMatch(src, /About: \$\{esc\((?:noDash\()?[\w.?]*title\)/, `${f} prints a raw title (ids and link markup) in About`);
  }
});

// BRO-8199: the real BRO-5123 text that reached the owner as one line of code names
// under bare Approved/Rejected. It must be held; the same decision written plainly goes out.
const BRO5123_Q = "no citable source exists for the 3 star deals (re-confirmed by Codex 2026-11-20), and the BRO-4989 checker ruling is still not posted. Keep Music Man, Hell's Kitchen, Gypsy held as star-deal-unknown at the sourcedStarDeals switch, or reclassify Hell's Kitchen as not star-driven. Recommendation: keep held.";
const BRO5123_DESC = `DECISION NEEDED (owner judgment, already stated 2026-11-20): ${BRO5123_Q}\n\n<!-- decision-promoted-from-report -->`;
const CLEAR_Q = 'For three shows we cannot find what their stars were paid. Should their profit estimates stay hidden until we can?';
const CLEAR_DESC = [
  `DECISION NEEDED: ${CLEAR_Q}`,
  'In plain words: A star deal is extra pay a big name gets, often a share of ticket sales. It makes a show slower to earn back its money.',
  'Why this is your call: it decides what the site shows readers for three shows.',
  'Option A - hide them: nothing on the site rests on a guess / three shows lose their estimate',
  'Option B - keep the guesses: the estimates stay / they rest on numbers nobody can cite',
  'My recommendation: A because the site never shows figures it cannot source.',
  'Default: the guesses stay on the site.',
].join('\n');

test('BRO-8199: the BRO-5123 email is held as unclear and says why', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  const r = clarityHold({ question: BRO5123_Q, description: BRO5123_DESC });
  assert.ok(r, 'held');
  for (const want of [/camelCase/, /internal tool words/, /Option A/, /Why this is your call/, /My recommendation/]) assert.match(r, want);
});

test('BRO-8199: the same decision written plainly is not held, and the plain-words line is in the email', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  assert.equal(clarityHold({ question: CLEAR_Q, description: CLEAR_DESC }), null);
  const { html } = buildDecisionEmail({ decision: { identifier: 'BRO-5123', title: 'Star deals', url: 'https://linear.app/x', question: CLEAR_Q }, description: CLEAR_DESC, secret, now: 0 });
  assert.match(html, /A star deal is extra pay/);
  assert.match(html, /Choose Option A/);
  assert.ok(html.indexOf('A star deal is') < html.indexOf('Choose Option A'), 'background sits above the buttons');
});

test('BRO-8199: an owner task needs no options but still no code names; ordinary product names pass', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  const task = 'DECISION NEEDED: Finish the photo ID check for AdSense.\nWhy this is your call: only you can.\nOwner step 1: open AdSense.';
  assert.equal(clarityHold({ question: 'Finish the photo ID check for AdSense.', description: task }), null);
  assert.match(clarityHold({ question: 'Set APPROVAL_HMAC_SECRET in Vercel.', description: task.replace('Finish the photo ID check for AdSense.', 'Set APPROVAL_HMAC_SECRET in Vercel.') }) || '', /underscores/);
  const { jargonIn } = require('../../src/lib/owner-decision-link.js');
  for (const ok of ['Should the iPhone app show YouTube trailers?', 'Spend $400 on macOS ads?', "Keep Hell's Kitchen hidden?"]) assert.deepEqual(jargonIn(ok), [], ok);
});

test('BRO-8199: kill switch OWNER_DECISION_CLARITY_HOLD_DISABLED=1 sends as before', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  process.env.OWNER_DECISION_CLARITY_HOLD_DISABLED = '1';
  try { assert.equal(clarityHold({ question: BRO5123_Q, description: BRO5123_DESC }), null); }
  finally { delete process.env.OWNER_DECISION_CLARITY_HOLD_DISABLED; }
});

test('BRO-8199 review: visual approvals are never held; "verify" and card numbers in prose are fine', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  const { jargonIn } = require('../../src/lib/owner-decision-link.js');
  assert.deepEqual(jargonIn('Should we verify the ticket prices before launch?'), []);
  assert.equal(clarityHold({ question: 'Is the [BRO-12](https://linear.app/x) badge change OK?', description: 'DECISION NEEDED: Is the [BRO-12](https://linear.app/x) badge change OK?\nWhy this is your call: taste.\nOption A - ship: x / y\nOption B - drop: x / y\nMy recommendation: A because x.' }), null);
  const { parseVisualApproval } = require('../../src/lib/owner-decision-link.js');
  const vis = `DECISION NEEDED: Approve the visual change to src/components/ScoreBadge.tsx? (ref 0123456789ab)\nVISUAL-APPROVAL: patch=${'a'.repeat(40)} verdict=${'b'.repeat(40)} hold=visual-hold/badge`;
  assert.ok(parseVisualApproval(vis), 'fixture is a real visual approval');
  assert.equal(clarityHold({ question: 'Approve the visual change to src/components/ScoreBadge.tsx?', description: vis }), null);
});

test('BRO-8199 review: the full card question is judged, not the 220-character cut', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  const long = `Should we ${'really '.repeat(50)}do it?`;
  const desc = `DECISION NEEDED: ${long}\nWhy this is your call: x.\nOption A - yes: a / b\nOption B - no: a / b\nMy recommendation: A because x.`;
  assert.match(clarityHold({ question: long.slice(0, 219) + '…', description: desc }) || '', /characters/);
});

test('BRO-8199 review: the digest offers only "Reply in my own words" on an unclear question', () => {
  const { answerButtonsFor } = require('./digest-answer-buttons.js');
  const issue = { identifier: 'BRO-5123', title: 'Star deals', description: BRO5123_DESC, labels: { nodes: [] } };
  const held = answerButtonsFor(issue, { secret, now: 0 });
  assert.deepEqual(held.map((b) => b.key), ['own']);
  const ok = answerButtonsFor({ ...issue, description: CLEAR_DESC }, { secret, now: 0 });
  assert.ok(Array.isArray(ok) && ok.length >= 3, 'a clear question keeps its buttons');
});

test('BRO-8199 ship-check: code names in backticks are judged, not stripped into a hole', () => {
  const { clarityHold } = require('./owner-decision-email.js');
  const rest = '\nWhy this is your call: x.\nOption A - yes: a / b\nOption B - no: a / b\nMy recommendation: A because x.';
  const desc = 'DECISION NEEDED: Should we turn on `sourcedStarDeals` now?' + rest;
  // findDecisionQuestion hands the emailer the stripped line ("Should we turn on  now?").
  assert.match(clarityHold({ question: 'Should we turn on  now?', description: desc }) || '', /backticks/);
  const { listOpenDecisions } = require('../../src/lib/owner-decision-link.js');
  const [row] = listOpenDecisions([{ identifier: 'BRO-1', title: 't', description: desc }]);
  assert.equal(row.unclear, true, 'the list page sees it as unclear too');
  const [okRow] = listOpenDecisions([{ identifier: 'BRO-2', title: 't', description: CLEAR_DESC }]);
  assert.equal(okRow.unclear, false);
});

test('BRO-8199 ship-check: escaped underscores are caught; plain links and "backtest" are not jargon', () => {
  const { jargonIn } = require('../../src/lib/owner-decision-link.js');
  assert.deepEqual(jargonIn('Turn on page\\_views now?'), ['a code name with underscores']);
  assert.deepEqual(jargonIn('Open https://dash.cloudflare.com/profile/api_tokens and make a token.'), []);
  assert.deepEqual(jargonIn('Open <https://example.com/docs/setup.md> and read it.'), []);
  assert.deepEqual(jargonIn('Should we backtest the formula?'), []);
});

test('BRO-8199 ship-check: the kill switch also lifts the report-time refusal', async () => {
  const { unclearBlock } = require('./report-owner-question-guard.js');
  assert.ok(unclearBlock(BRO5123_DESC).length);
  process.env.OWNER_DECISION_CLARITY_HOLD_DISABLED = '1';
  try { assert.deepEqual(unclearBlock(BRO5123_DESC), []); }
  finally { delete process.env.OWNER_DECISION_CLARITY_HOLD_DISABLED; }
});

test('BRO-8199 ship-check: a one-tap signed link is not refused at report time either', () => {
  const { unclearBlock } = require('./report-owner-question-guard.js');
  assert.deepEqual(unclearBlock('DECISION NEEDED: Tap https://broadwayscorecard.com/api/admin/gmail-reauth?t=abc_def and press Allow.'), []);
});

test('BRO-8199 ship-check: the unclear-question note does not reset the maybe-answered window', () => {
  const q = require('./owner-decision-quiet-period.js');
  const issue = { createdAt: '2026-11-01T00:00:00Z', comments: { nodes: [
    { body: 'A', createdAt: '2026-11-02T00:00:00Z' },
    { body: 'UNCLEAR QUESTION (BRO-8199): abc this decision is not emailed yet. Rewrite the DECISION NEEDED block.', createdAt: '2026-11-03T00:00:00Z' },
  ] } };
  const found = q.maybeAnswerComments ? q.maybeAnswerComments(issue, Date.parse('2026-11-04T00:00:00Z')) : null;
  if (found) assert.equal(found.length, 1, 'the owner "A" before the note still counts');
});

// BRO-8282: talk-to-the-session link.
const { findAskingSessionUrl } = require('./owner-decision-session-link.js');
const S1 = 'https://claude.ai/code/session_AAA111';
const S2 = 'https://claude.ai/code/session_BBB222';

test('asking session: prefers the comment carrying the DECISION NEEDED block, skips batch senders and host fallbacks', () => {
  const comments = [
    { createdAt: '2026-11-01', body: `Claimed by ${S1} at 2026-11-01` },
    { createdAt: '2026-11-02', body: `DECISION NEEDED: x\n<!-- session: ${S2} -->` },
    { createdAt: '2026-11-03', body: `Emailed the owner this decision with answer buttons.\n<!-- session: https://claude.ai/code/session_EMAILER -->` },
    { createdAt: '2026-11-04', body: 'Claimed by a session on Toms-Mac at now' },
  ];
  const opts = { now: '2026-11-05' };
  assert.equal(findAskingSessionUrl(comments, opts), S2);
  assert.equal(findAskingSessionUrl(comments.slice(0, 1), opts), null, 'BRO-8931: a bare Claimed-by never links');
});

test('asking session: null when none is known', () => {
  assert.equal(findAskingSessionUrl([{ body: 'Claimed by a session on Mac at now' }, { body: 'local session abc on Mac' }]), null);
  assert.equal(findAskingSessionUrl([]), null);
});

test('email renders the session link only when found, always the paths line', () => {
  const a = buildDecisionEmail({ decision, description: DESC, secret, now: 0, sessionUrl: S1 }).html;
  assert.match(a, /Talk to the Claude session that asked/);
  assert.ok(a.includes(`href="${S1}"`));
  const b = buildDecisionEmail({ decision, description: DESC, secret, now: 0 }).html;
  assert.doesNotMatch(b, /Talk to the Claude session/);
  assert.match(b, /a comment on the card that starts with "Answer:" is also read within minutes/);
  const c = buildDecisionEmail({ decision, description: DESC, secret, now: 0, sessionUrl: 'https://evil.example/x' }).html;
  assert.doesNotMatch(c, /evil\.example/);
});

test('asking session: no fallback to the latest session comment; "no DECISION NEEDED here" is not a block', () => {
  const opts = { now: '2026-11-05' };
  const comments = [
    { createdAt: '2026-11-01', body: `Session report (paused)\n<!-- session: ${S1} -->` },
    { createdAt: '2026-11-02', body: `Claimed by ${S2} at later` },
  ];
  assert.equal(findAskingSessionUrl(comments, opts), null);
  assert.equal(findAskingSessionUrl([{ createdAt: '2026-11-01', body: `no DECISION NEEDED here <!-- session: ${S2} -->` }, { createdAt: '2026-11-02', body: `DECISION NEEDED: q <!-- session: ${S1} -->` }], opts), S1);
});

test('roundup rows carry the session link only when known', () => {
  const { buildRoundupEmail } = require('./owner-decision-email.js');
  const html = buildRoundupEmail({ decisions: [{ identifier: 'BRO-1', title: 'a', sessionUrl: S1 }, { identifier: 'BRO-2', title: 'b' }], secret, now: 0 }).html;
  assert.equal(html.split('Talk to the Claude session that asked').length - 1, 1);
  assert.equal(html.split('Chat with Claude about this').length - 1, 1, 'BRO-9074: the other row gets a new chat');
});

test('backlog rows carry the session link only when known', () => {
  const { buildBacklogEmail } = require('./owner-decision-email.js');
  const html = buildBacklogEmail({ decisions: [{ identifier: 'BRO-1', title: 'a', sessionUrl: S1 }, { identifier: 'BRO-2', title: 'b' }], secret, now: 0 }).html;
  assert.equal(html.split('talk to the session that asked').length - 1, 1);
  assert.equal(html.split('chat with Claude about this').length - 1, 1, 'BRO-9074: the other row gets a new chat');
});

test('BRO-9074: a decision email with no live session still links a Claude chat about the card', () => {
  const { buildDecisionEmail } = require('./owner-decision-email.js');
  const description = 'DECISION NEEDED: Keep the rule?\nWhy this is your call: standing rule.\nOption A - allow: unlocks / risk\nOption B - keep: safe / slow\nMy recommendation: A because coverage.\nDefault: nothing changes.';
  const { html } = buildDecisionEmail({ decision: { identifier: 'BRO-6710', title: 'UK regional lift', question: 'Keep the rule?' }, description, secret, now: 0 });
  assert.match(html, /href="https:\/\/claude\.ai\/code\/new\?repo=thomaspryor\/Broadwayscore&amp;q=[^"]*BRO-6710[^"]*"[^>]*>Chat with Claude about this</);
});
