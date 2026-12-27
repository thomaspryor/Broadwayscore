// LIVE-DATA-LANE: reads data/audit/digest-autofix-ledger.jsonl (bot ledger); data/audit/backlog-drain-ledger.jsonl (untracked core data). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const {
  renderEmail, renderItem, renderUsageBlock, renderRecheckBlock, extractWhy, summarizeQueue,
  buildPlainLanguageItemPrompt, sanitizePlainLanguageText,
  renderHealthDigestBlock, healthIssueCount, renderAutofixBlock, autofixLoopDeadMessage,
  renderNamedDigestBlock, renderDailyDigestBlock, renderOpeningDigestBlock, renderRedditDigestBlock,
  filterForbiddenQueued,
  buildOwnerView, renderOwnerTopBlock, renderNeedsAttentionBlock, ownerFixStatus,
  OWNER_HANDLED_STATES, OWNER_FIX_STATUS,
} = require('./autonomous-email-render.js');

// ── Owner-first view (2026-09-24 digest rework) ─────────────────────────────
test('buildOwnerView: splits visitor vs internal rows; unknown names count as visitor', () => {
  const v = buildOwnerView({
    health: {
      errors: [{ name: 'Main: red streak' }, { name: 'Brand new check' }],
      warns: [{ name: 'Stuck work: paused P0/P1 cards' }, { name: 'SEO: health' }],
      autoFixedCount: 2,
    },
    autofixRows: [{ state: 'in-progress' }, { state: 'dispatched' }, { state: 'queued' }, { state: 'decision' }],
  });
  assert.equal(v.siteState, 'affected');
  assert.deepEqual(v.visitorErrors.map(r => r.name), ['Brand new check']);
  assert.equal(v.internalCount, 2);
  assert.equal(v.tracked, 3); // decision rows are not "maintenance"
  // Only the liveness-checked row is "in progress"; a dispatch is unconfirmed.
  assert.equal(v.inProgress, 1);
  assert.equal(v.launched, 1);
  assert.equal(v.autoFixed, 2);
});

// Codex P1-1: no "already working on this" without row-level evidence.
test('ownerFixStatus: every state reports its own verified execution status, never blanket reassurance', () => {
  const row = { name: 'Data: reviewed shows missing from shows.json' };
  const st = (state) => ownerFixStatus(row, [{ name: row.name, state }]);
  assert.equal(st('in-progress'), 'a fix session is working on it now');
  assert.match(st('dispatched'), /not confirmed yet/);
  assert.match(st('card-failed'), /not being fixed automatically yet/);
  assert.match(st('parked'), /not being fixed automatically/);
  assert.match(st('no-live-session'), /not confirmed/);
  assert.match(st('queued'), /not started yet/);
  assert.equal(ownerFixStatus(row, null), 'no automatic fix confirmed');
  assert.equal(ownerFixStatus(row, [{ name: 'other', state: 'in-progress' }]), 'no automatic fix confirmed');
  // Folded row: matched through `affected`.
  assert.equal(ownerFixStatus(row, [{ name: 'x', state: 'in-progress', affected: [{ name: row.name }] }]), 'a fix session is working on it now');
  // Fleet-wide dead loop overrides a stale in-progress claim.
  assert.match(ownerFixStatus(row, [{ name: row.name, state: 'in-progress' }], true), /not being fixed automatically/);
});

test('renderOwnerTopBlock: a failed visitor row never reads "already working on this"', () => {
  const health = { errors: [{ name: 'Data: reviewed shows missing from shows.json' }], warns: [] };
  const v = buildOwnerView({ health, autofixRows: [{ name: 'Data: reviewed shows missing from shows.json', state: 'card-failed' }] });
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /Reviewed shows missing from the site/);
  assert.match(html, /not being fixed automatically yet/);
  assert.doesNotMatch(html, /already working|being fixed automatically right now/);
});

test('renderOwnerTopBlock: a dead loop is stated once, and no row claims a fix', () => {
  const health = { errors: [{ name: 'Data: reviewed shows missing from shows.json' }], warns: [{ name: 'SEO: health' }] };
  const v = buildOwnerView({ health, autofixRows: [{ name: 'SEO: health', state: 'in-progress' }], loopDead: true });
  const html = renderOwnerTopBlock(v, {});
  assert.equal(html.split('Automatic fixing looks stalled').length - 1, 1);
  assert.doesNotMatch(html, /working on it now/);
});

// BRO-5430 (owner 2026-10-16): problems the automation already owns never
// reach the owner's top block or subject; only rows nothing is fixing do.
test('buildOwnerView: automation-owned visitor rows leave the owner list; unfixed ones stay', () => {
  const health = {
    errors: [{ name: 'Quality: star-vs-score mismatch' }, { name: 'Data: reviewed shows missing from shows.json' }],
    warns: [{ name: 'SEO: health' }, { name: 'Quality: Show Score gap' }],
  };
  const autofixRows = [
    { name: 'Quality: star-vs-score mismatch', state: 'card-filed' },
    { name: 'Data: reviewed shows missing from shows.json', state: 'parked' },
    { name: 'SEO: health', state: 'watching' },
    { name: 'Quality: Show Score gap', state: 'tracked' },
  ];
  const v = buildOwnerView({ health, autofixRows });
  assert.deepEqual(v.visitorItems.map((i) => i.name), ['Data: reviewed shows missing from shows.json']);
  assert.equal(v.siteState, 'affected');
  assert.equal(v.visitorHandled, 3);
  assert.equal(v.visitorHandledWatching, 1);
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /Reviewed shows missing from the site/);
  assert.match(html, /3 more are with the automation, nothing for you to do: 2 already have fix tickets; 1 new, which gets a fix ticket/);
  assert.doesNotMatch(html, /being watched/);
});

test('buildOwnerView: every visitor row handled -> siteState handled, no warning box, nothing for the owner', () => {
  const health = { errors: [{ name: 'Quality: star-vs-score mismatch' }], warns: [{ name: 'SEO: health' }] };
  const v = buildOwnerView({ health, autofixRows: [
    { name: 'Quality: star-vs-score mismatch', state: 'queued' }, { name: 'SEO: health', state: 'watching' },
  ] });
  assert.equal(v.siteState, 'handled');
  assert.deepEqual(v.visitorItems, []);
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /2 problems visitors could notice, none need you: 1 already has a fix ticket; 1 new, which gets a fix ticket if still there after 3 days\./);
  assert.match(html, /Nothing needs your attention this morning/);
  assert.doesNotMatch(html, /Visitors may notice a problem|being fixed/);
});

test('buildOwnerView: nothing counts as handled without row evidence (no rows, failed rows, dead loop)', () => {
  const health = { errors: [{ name: 'Quality: star-vs-score mismatch' }], warns: [] };
  assert.equal(buildOwnerView({ health, autofixRows: null }).visitorItems.length, 1, 'autofix crashed');
  for (const state of ['parked', 'card-failed', 'no-live-session', 'decision']) {
    assert.equal(buildOwnerView({ health, autofixRows: [{ name: 'Quality: star-vs-score mismatch', state }] }).visitorItems.length, 1, state);
  }
  const dead = buildOwnerView({ health, autofixRows: [{ name: 'Quality: star-vs-score mismatch', state: 'in-progress' }], loopDead: true });
  assert.equal(dead.visitorItems.length, 1, 'dead loop: listed');
  assert.equal(dead.siteState, 'affected');
});

// Ship-check P1 (BRO-5430): a visitor ERROR with no ticket yet is never
// hidden; and an owner-accepted row is not called an automatic fix.
test('buildOwnerView: a watching visitor error stays listed; acknowledged rows are not called a fix', () => {
  const health = { errors: [{ name: 'Credits: ScrapingBee low' }], warns: [{ name: 'SEO: health' }] };
  const v = buildOwnerView({ health, autofixRows: [
    { name: 'Credits: ScrapingBee low', state: 'watching' }, { name: 'SEO: health', state: 'acknowledged' },
  ] });
  assert.deepEqual(v.visitorItems.map((i) => i.name), ['Credits: ScrapingBee low']);
  assert.equal(v.siteState, 'affected');
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /1 more is with the automation, nothing for you to do: 1 already known, with a set end date\./);
  assert.doesNotMatch(html, /fix ticket/);
});

// A new autofix state must be classified on purpose, never by accident.
test('OWNER_HANDLED_STATES: every owner-facing fix state is classified', () => {
  const notHandled = new Set(['card-failed', 'parked', 'launch-refused', 'no-live-session']);
  for (const state of Object.keys(OWNER_FIX_STATUS)) {
    assert.ok(OWNER_HANDLED_STATES.has(state) !== notHandled.has(state), `classify '${state}' as handled or not handled`);
  }
  for (const state of OWNER_HANDLED_STATES) assert.ok(state in OWNER_FIX_STATUS, `${state} needs an OWNER_FIX_STATUS line`);
});

test('buildOwnerView: two rows on one plain line stay listed if either is unfixed', () => {
  // Both names map to the same plain line via plainHealthLine's prefix rules.
  const health = { errors: [{ name: 'Data: reviewed shows missing from shows.json' }, { name: 'Data: reviewed shows missing from shows.json (batch 2)' }], warns: [] };
  const v = buildOwnerView({ health, autofixRows: [
    { name: 'Data: reviewed shows missing from shows.json', state: 'card-filed' },
    { name: 'Data: reviewed shows missing from shows.json (batch 2)', state: 'card-failed' },
  ] });
  assert.equal(v.visitorHandled, 0, 'the handled first member does not hide the failed second one');
  assert.equal(v.visitorItems.length, 1, 'one merged line');
  assert.equal(v.visitorItems[0].plain, 'Reviewed shows missing from the site');
  assert.match(v.visitorItems[0].status, /not being fixed automatically yet/);
  // Handled error + unfixed warning on one line: listed at the warning's severity.
  const mixed = buildOwnerView({
    health: { errors: [{ name: 'Data: reviewed shows missing from shows.json' }], warns: [{ name: 'Data: reviewed shows missing from shows.json (batch 2)' }] },
    autofixRows: [
      { name: 'Data: reviewed shows missing from shows.json', state: 'card-filed' },
      { name: 'Data: reviewed shows missing from shows.json (batch 2)', state: 'parked' },
    ],
  });
  assert.equal(mixed.visitorItems[0].severity, 'warn');
  assert.equal(mixed.siteState, 'minor');
});

// Codex P1-2: parked-in-review work is owner work, deduped against approvals.
test('buildOwnerView: review-queue items count as decisions, de-duplicated against awaitingOwner', () => {
  const same = { title: 'BRO-9: approve homepage', url: 'https://linear.app/x/BRO-9' };
  const v = buildOwnerView({
    health: { errors: [], warns: [] },
    awaitingOwner: { items: [same] },
    inReviewBacklog: { items: [same, { title: 'BRO-10: finished fix', url: 'https://linear.app/x/BRO-10' }], moreCount: 3 },
  });
  assert.equal(v.decisions, 1 + 1 + 3);
  assert.deepEqual(v.reviewQueue.items.map(i => i.title), ['BRO-10: finished fix']);
  const onlyDupes = buildOwnerView({ health: { errors: [], warns: [] }, awaitingOwner: { items: [same] }, inReviewBacklog: { items: [same], moreCount: 0 } });
  assert.equal(onlyDupes.reviewQueue, null);
  assert.equal(onlyDupes.decisions, 1);
});

// Codex P1-3: a visitor warning is never an all-clear.
test('buildOwnerView/renderOwnerTopBlock: visitor warnings show at the top with their plain description', () => {
  const health = { errors: [{ name: 'Main: red streak' }], warns: [{ name: 'Deploy: production freshness' }] };
  const v = buildOwnerView({ health, autofixRows: [] });
  assert.equal(v.siteState, 'minor');
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /Site mostly OK\. 1 minor issue visitors could notice/);
  assert.match(html, /Site updates not reaching the live site/);
  assert.match(html, /no automatic fix confirmed/);
  assert.doesNotMatch(html, /working normally|tidied up automatically/);
});

test('buildOwnerView: without autofix rows only decision:true queued rows are decisions', () => {
  const v = buildOwnerView({
    health: { errors: [], warns: [], queued: [{ title: 'A', decision: true }, { title: 'B' }, { title: 'T1 Coverage Scoreboard', decision: true }] },
    autofixRows: null,
  });
  assert.equal(v.siteState, 'ok');
  assert.deepEqual(v.decisionQueued.map(q => q.title), ['A']);
  assert.deepEqual(v.otherQueued.map(q => q.title), ['B']);
  assert.equal(v.decisions, 1);
});

test('buildOwnerView: no health snapshot is "unknown", never "ok"', () => {
  assert.equal(buildOwnerView({ health: null }).siteState, 'unknown');
});

test('renderOwnerTopBlock: escapes names and never renders a red X', () => {
  const v = buildOwnerView({ health: { errors: [{ name: '<b>x</b>' }], warns: [] } });
  const html = renderOwnerTopBlock(v, {});
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/);
  assert.ok(!html.includes('❌'));
  assert.match(html, /No decisions needed from you/);
});

test('renderNeedsAttentionBlock: empty input renders nothing; items keep their one-click link', () => {
  assert.equal(renderNeedsAttentionBlock([]), '');
  const html = renderNeedsAttentionBlock([{ title: 'Pick one', actionUrl: 'https://broadwayscorecard.com/api/autonomous-action?sig=a' }]);
  assert.match(html, /Needs your attention/);
  assert.match(html, /Dispatch a fix/);
});
const { buildDispatchUrl, verifyDispatchSignature, attachHealthFixUrls } = require('./dispatch-link.js');
const { CHECK_NAME: AUTOFIX_EFFECTIVENESS_CHECK_NAME } = require('./autofix-effectiveness.js');

const STATS = {
  runId: 'run-x',
  tonight: { usd: 2.13, tokensIn: 150000, tokensOut: 22000, byModel: { 'claude-sonnet-5': { tokensIn: 150000, tokensOut: 22000, usd: 2.13 } } },
  week: { usd: 11.4, tokensIn: 800000, tokensOut: 90000 },
  paceMonthlyUSD: 48.86,
};

const ITEM = {
  name: 'Fix bsc-next tie-break', why: 'Sort order was wrong for equal priorities.',
  summary: 'Reordered the comparator and added a test.', branch: 'auto/fix-bsc-next-abc123',
  usd: 0.42, checks: ['colocated-tests: PASS', 'card-check: PASS'],
  approveUrl: 'https://x/api/autonomous-action?action=approve&sig=a',
  rejectUrl: 'https://x/api/autonomous-action?action=reject&sig=b',
};

test('email carries why-line ABOVE done-line, PASS badge, cost tag, both buttons', () => {
  const html = renderEmail({ items: [ITEM], stats: STATS, awaitingTotal: 1 });
  assert.match(html, /Why:<\/b> Sort order was wrong/);
  assert.match(html, /Done:<\/b> Reordered the comparator/);
  assert.ok(html.indexOf('Why:') < html.indexOf('Done:'), 'why line renders above done line');
  assert.match(html, />PASS</);
  assert.match(html, /~\$0\.42/);
  assert.match(html, /action=approve/);
  assert.match(html, /action=reject/);
});

test('usage block is the 3-row table with model split demoted to grey line', () => {
  const html = renderUsageBlock(STATS, null, {});
  assert.match(html, />Tonight<\/td>/);
  assert.match(html, /\$2\.13/);
  assert.match(html, />This week<\/td>/);
  assert.match(html, /\$11\.40/);
  assert.match(html, />Monthly pace<\/td>/);
  assert.match(html, /~\$48\.86/);
  assert.match(html, /sonnet-5 \$2\.13 \(150k in \/ 22k out\)/);
});

test('NO invented budget: no % without weeklyUSD or an admin spend limit', () => {
  assert.doesNotMatch(renderUsageBlock(STATS, null, {}), /%/);
  assert.doesNotMatch(renderUsageBlock(STATS, null, { weeklyUSD: null }), /%/);
});

test('weeklyUSD configured → % of weekly budget appears', () => {
  const html = renderUsageBlock(STATS, null, { weeklyUSD: 35 });
  assert.match(html, /33% of \$35\/wk budget/);
});

test('admin actuals replace ledger week + loop share broken out; spend limit anchors %', () => {
  const html = renderUsageBlock(STATS, { actualUSD7d: 40.25, spendLimitUSD: 200 }, {});
  assert.match(html, /This week \(account\)/);
  assert.match(html, /\$40\.25/);
  assert.match(html, /20% of \$200 account limit/);
  assert.match(html, /loop's share this week: \$11\.40 \(ledger\)/);
  // configured weeklyUSD outranks the account limit as the anchor
  const html2 = renderUsageBlock(STATS, { actualUSD7d: 40.25, spendLimitUSD: 200 }, { weeklyUSD: 40 });
  assert.match(html2, /101% of \$40\/wk budget/);
});

test('status items live in the footer, not the usage box', () => {
  const html = renderEmail({ items: [], stats: STATS, lastRunNote: 'last run activity 2026-07-13 07:45 UTC', awaitingTotal: 4 });
  const usageStart = html.indexOf('Tonight');
  const footer = html.indexOf('last run activity');
  assert.ok(footer > usageStart, 'footer renders after the usage block');
  assert.match(html, /4 awaiting approval/);
});

test('failed count renders only when nonzero; throttle note appears', () => {
  const none = renderEmail({ items: [], stats: STATS, failedCount: 0, awaitingTotal: 0 });
  assert.doesNotMatch(none, /failed overnight/);
  const some = renderEmail({ items: [], stats: STATS, failedCount: 2, throttled: '9 items already await approval (max 8)', awaitingTotal: 9 });
  assert.match(some, /2 cards failed overnight/);
  assert.match(some, /⚠️ 9 items already await approval/);
});

// ── Plain-language item copy (owner scope-add 2026-07-14) ──────────────────

test('renderItem: plainText present becomes the primary text, technical detail demotes', () => {
  const html = renderEmail({
    items: [{ ...ITEM, plainText: 'Some outlets were showing junk names like "co" instead of the real publication. This fix adds test coverage only, nothing changes on the live site today.' }],
    stats: STATS, awaitingTotal: 1,
  });
  assert.match(html, /Some outlets were showing junk names/);
  // technical detail still present, but demoted (no longer the bold Why:/Done: labels)
  assert.match(html, /Why: Sort order was wrong/);
  assert.match(html, /Done: Reordered the comparator/);
  assert.doesNotMatch(html, /<b>Why:<\/b>/);
  assert.doesNotMatch(html, /<b>Done:<\/b>/);
  // primary text renders before the demoted technical block
  assert.ok(html.indexOf('Some outlets were showing junk names') < html.indexOf('Why: Sort order was wrong'));
});

test('renderItem: no plainText falls back to the old bold Why/Done layout (backward compat)', () => {
  const html = renderEmail({ items: [ITEM], stats: STATS, awaitingTotal: 1 });
  assert.match(html, /<b>Why:<\/b> Sort order was wrong/);
  assert.match(html, /<b>Done:<\/b> Reordered the comparator/);
});

test('renderItem: plainText is html-escaped like every other card-sourced field', () => {
  const html = renderEmail({
    items: [{ ...ITEM, plainText: 'Uses <script>alert(1)</script> & other stuff' }],
    stats: STATS, awaitingTotal: 1,
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

test('buildPlainLanguageItemPrompt: carries card context, forbids jargon, asks for exactly 2 sentences', () => {
  const p = buildPlainLanguageItemPrompt({ name: 'Fix garbage slugs', why: 'co.uk hosts produce junk outlet ids', summary: 'Added regression fixtures to provisional-outlet-onboarding.test.mjs' });
  assert.match(p, /Fix garbage slugs/);
  assert.match(p, /co\.uk hosts produce junk outlet ids/);
  assert.match(p, /EXACTLY 2 short sentences/);
  assert.match(p, /no em dashes/);
  assert.match(p, /never function names, file paths/);
});

test('buildPlainLanguageItemPrompt: tolerates missing why/summary', () => {
  const p = buildPlainLanguageItemPrompt({ name: 'X' });
  assert.match(p, /none given/);
});

test('sanitizePlainLanguageText: strips em/en dashes, collapses whitespace, never throws on garbage input', () => {
  assert.equal(sanitizePlainLanguageText('Reviews were wrong — now fixed'), 'Reviews were wrong, now fixed');
  assert.equal(sanitizePlainLanguageText('a  b   c'), 'a b c');
  assert.equal(sanitizePlainLanguageText('trailing space , here'), 'trailing space, here');
  assert.equal(sanitizePlainLanguageText(null), '');
  assert.equal(sanitizePlainLanguageText(undefined), '');
  assert.equal(sanitizePlainLanguageText('  '), '');
});

test('extractWhy pulls the first sentence of the Problem section', () => {
  assert.equal(
    extractWhy('## Problem\nSort order was wrong. It also crashed.\n\n## Evidence\nstuff'),
    'Sort order was wrong.',
  );
  assert.equal(extractWhy(''), null);
  assert.equal(extractWhy('no headings, just text about the card'), 'no headings, just text about the card');
  const long = extractWhy(`## Problem\n${'x'.repeat(400)}\n## Next`);
  assert.ok(long.length <= 220);
});

test('html-escapes card-sourced strings', () => {
  const html = renderEmail({
    items: [{ ...ITEM, name: 'XSS <script>alert(1)</script>', why: 'a & b' }],
    stats: STATS, awaitingTotal: 1,
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /XSS &lt;script&gt;/);
  assert.match(html, /a &amp; b/);
});

// ── 0-planned skip breakdown (night-1 fix #2) ───────────────────────────────

// Mirrors the real 2026-07-13 night-1 queue shape: 30 triaged, 0 planned.
const ZERO_PLAN_QUEUE = {
  generatedAt: '2026-07-13T07:31:58.758Z',
  counts: { total: 6, fetched: 24, candidates: 3, attempt: 0, split: 0, skip: 6, failed: 0 },
  plan: [],
  entries: [
    { card: { name: 'a' }, preFilter: { eligible: false, reason: 'category "Marketing" is human territory' }, decision: 'skip' },
    { card: { name: 'b' }, preFilter: { eligible: false, reason: 'category "Partnerships" is human territory' }, decision: 'skip' },
    { card: { name: 'c' }, preFilter: { eligible: false, reason: 'title is a human action ("Email volunteers")' }, decision: 'skip' },
    { card: { name: 'd' }, preFilter: { eligible: false, reason: 'deny-tag "scoring"' }, decision: 'skip' },
    { card: { name: 'e' }, preFilter: { eligible: true, reason: null }, triage: { eligible: false, size: 'S', reason: 'requires editing src/' }, decision: 'skip' },
    { card: { name: 'f' }, preFilter: { eligible: true, reason: null }, triage: { eligible: false, size: 'M', reason: 'requires editing data/shows.json' }, decision: 'skip' },
  ],
};

test('summarizeQueue buckets skip reasons and produces the unlock line', () => {
  const qs = summarizeQueue(ZERO_PLAN_QUEUE);
  assert.equal(qs.total, 6);
  assert.equal(qs.fetched, 24);
  const byReason = Object.fromEntries(qs.buckets.map(b => [b.reason, b.n]));
  assert.equal(byReason['human territory (marketing/partnerships)'], 2);
  assert.equal(byReason['human-action title (emailing, posting, meeting)'], 1);
  assert.equal(byReason['deny-tagged domain (email/commercial/scoring/ios)'], 1);
  assert.equal(byReason["outside the loop's write scope (needs excluded paths or human judgment)"], 2);
  assert.match(qs.unlock, /allowed paths/);
});

test('summarizeQueue is null when work WAS planned or the queue is unusable', () => {
  assert.equal(summarizeQueue({ ...ZERO_PLAN_QUEUE, counts: { ...ZERO_PLAN_QUEUE.counts, attempt: 2 } }), null);
  assert.equal(summarizeQueue(null), null);
  assert.equal(summarizeQueue({}), null);
});

test('0-planned email renders the breakdown; planned email omits it', () => {
  const qs = summarizeQueue(ZERO_PLAN_QUEUE);
  const html = renderEmail({ items: [], stats: STATS, queueSummary: qs, awaitingTotal: 0 });
  assert.match(html, /Why nothing was planned: 6 triaged \(of 24 fetched\), 0 workable/);
  assert.match(html, /human territory \(marketing\/partnerships\)/);
  assert.match(html, /What would unlock work/);
  const withItems = renderEmail({ items: [ITEM], stats: STATS, queueSummary: qs, awaitingTotal: 1 });
  assert.doesNotMatch(withItems, /Why nothing was planned/);
});

// ── run-skip banner (auth pre-flight, night-1 fix #3) ───────────────────────

test('run-skipped note renders as the top red banner', () => {
  const note = 'auth: claude CLI login expired on Mac Studio — run skipped, no cards attempted (401 authentication_error)';
  const html = renderEmail({ items: [], stats: STATS, runSkipped: note, awaitingTotal: 0 });
  assert.match(html, /⛔ auth: claude CLI login expired on Mac Studio/);
  const clean = renderEmail({ items: [], stats: STATS, awaitingTotal: 0 });
  assert.doesNotMatch(clean, /⛔/);
});

// #476: a monitor-night executor skip is a deliberate deferral, not a
// failure — it gets its own amber banner distinct from runSkipped's red one,
// and the deferred-work count must survive into the rendered HTML.
test('executor-skipped note renders as an amber banner, distinct from run-skipped', () => {
  const note = 'executor skipped (monitor night): 5 planned attempts deferred to tomorrow';
  const html = renderEmail({ items: [], stats: STATS, executorSkipped: note, awaitingTotal: 0 });
  assert.match(html, /⏸ executor skipped \(monitor night\): 5 planned attempts deferred/);
  assert.doesNotMatch(html, /⛔/);
  const clean = renderEmail({ items: [], stats: STATS, awaitingTotal: 0 });
  assert.doesNotMatch(clean, /⏸/);
});

test('renderAttentionBlock: empty input renders nothing', () => {
  const { renderAttentionBlock } = require('./autonomous-email-render.js');
  assert.equal(renderAttentionBlock(null), '');
  assert.equal(renderAttentionBlock({ configWarnings: [], failedCards: [], parkedItems: [] }), '');
});

test('renderAttentionBlock: each category renders with its owner action, escaped', () => {
  const { renderAttentionBlock } = require('./autonomous-email-render.js');
  const html = renderAttentionBlock({
    configWarnings: ['size M is enabled but can never be admitted <script>'],
    failedCards: [{ name: 'Byline recovery & cleanup' }],
    parkedItems: [{ name: 'Clean up 10 clusters', size: 'L' }],
    attemptMemoryParked: [{ name: 'Flaky migration card', reason: 'parked: failed 2x unchanged (fail 1 | fail 2) — edit the card or clear the park to retry' }],
  });
  assert.match(html, /4 items stalling the loop/);
  assert.match(html, /&lt;script&gt;/);              // escaped
  assert.match(html, /Byline recovery &amp; cleanup/);
  assert.match(html, /ask in the project chat to retry it or drop it/);
  assert.match(html, /sized L/);
  assert.match(html, /interactive session/);
  assert.match(html, /Flaky migration card — parked: failed 2x unchanged/);
  assert.match(html, /re-enter the pool, or clear its park/);
  assert.doesNotMatch(html, /<script>/);
});

test('renderAttentionBlock: attemptMemoryParked alone still renders (no crash on missing field elsewhere)', () => {
  const { renderAttentionBlock } = require('./autonomous-email-render.js');
  const html = renderAttentionBlock({
    attemptMemoryParked: [{ name: 'Solo parked card', reason: 'parked: failed 2x unchanged — edit the card or clear the park to retry' }],
  });
  assert.match(html, /1 item stalling the loop/);
  assert.match(html, /Solo parked card/);
});

test('attentionCountOf counts attemptMemoryParked, but actionableAttentionCountOf excludes it (ship-check: routine skip, not an owner decision)', () => {
  const { attentionCountOf, actionableAttentionCountOf } = require('./autonomous-email-render.js');
  const attention = {
    configWarnings: [],
    failedCards: [],
    parkedItems: [],
    attemptMemoryParked: [{ name: 'a' }, { name: 'b' }],
  };
  assert.equal(attentionCountOf(attention), 2);
  assert.equal(actionableAttentionCountOf(attention), 0);
});

test('renderEmail: attention block appears above approval items', () => {
  const { renderEmail } = require('./autonomous-email-render.js');
  const html = renderEmail({
    items: [{ name: 'Some pass card', branch: 'b', usd: 1, checks: [], approveUrl: 'https://x/a', rejectUrl: 'https://x/r' }],
    attention: { failedCards: [{ name: 'Wedged card' }], configWarnings: [], parkedItems: [] },
    stats: { runId: null, tonight: { usd: 0, byModel: {} }, week: { usd: 0 }, paceMonthlyUSD: null },
  });
  const attnIdx = html.indexOf('stalling the loop');
  const itemIdx = html.indexOf('Some pass card');
  assert.ok(attnIdx > -1 && itemIdx > -1 && attnIdx < itemIdx, `attention(${attnIdx}) must precede items(${itemIdx})`);
});

// ── One-line summary + demoted context divider (card #409 reformat) ─────────

test('renderSummaryLine: items → "N fixes waiting for your tap", cost, "nothing broken" when clean', () => {
  const { renderSummaryLine } = require('./autonomous-email-render.js');
  const html = renderSummaryLine({ items: [ITEM, ITEM], stats: STATS });
  assert.match(html, /2 fixes waiting for your tap/);
  assert.match(html, /\$2\.13 overnight/);
  assert.match(html, /nothing broken/);
});

test('renderSummaryLine: singular fix, and 0-item morning reads calm', () => {
  const { renderSummaryLine } = require('./autonomous-email-render.js');
  assert.match(renderSummaryLine({ items: [ITEM], stats: STATS }), /1 fix waiting for your tap/);
  assert.match(renderSummaryLine({ items: [], stats: STATS }), /Nothing needs you this morning/);
});

test('renderSummaryLine: failures/attention/stuck-digest flip health to "N things to look at"', () => {
  const { renderSummaryLine } = require('./autonomous-email-render.js');
  assert.match(renderSummaryLine({ items: [], stats: STATS, failedCount: 2 }), /2 things to look at below/);
  assert.match(renderSummaryLine({ items: [], stats: STATS, attention: { failedCards: [{ name: 'x' }], configWarnings: [], parkedItems: [] } }), /1 thing to look at below/);
  assert.doesNotMatch(renderSummaryLine({ items: [], stats: STATS, failedCount: 2 }), /nothing broken/);
});

test('renderSummaryLine: run-skipped headline suppresses the health word', () => {
  const { renderSummaryLine } = require('./autonomous-email-render.js');
  const html = renderSummaryLine({ items: [], stats: STATS, runSkipped: 'auth: login expired' });
  assert.match(html, /The overnight run did not finish/);
  assert.doesNotMatch(html, /nothing broken/);
});

test('digestStuckCount: counts each stuck signal, 0 when clean or absent', () => {
  const { digestStuckCount } = require('./autonomous-email-render.js');
  assert.equal(digestStuckCount(null), 0);
  assert.equal(digestStuckCount({ commits: { reviewDelta: -5 }, stuck: {} }), 0);
  assert.equal(digestStuckCount({ commits: { reviewDelta: -152 }, stuck: { worktrees: ['a'] } }), 2);
});

test('renderEmail: summary line leads, and ALL informational context sits below the divider', () => {
  const qs = summarizeQueue(ZERO_PLAN_QUEUE);
  const html = renderEmail({ items: [ITEM], stats: STATS, queueSummary: qs, awaitingTotal: 1, lastRunNote: 'last run activity 2026-07-24 08:00 UTC' });
  const summaryIdx = html.indexOf('1 fix waiting for your tap');
  const itemIdx = html.indexOf(ITEM.name);
  const dividerIdx = html.indexOf('For your records');
  const usageIdx = html.indexOf('Tonight');
  const footerIdx = html.indexOf('last run activity');
  // summary → item → divider → usage → footer, strictly in that order
  assert.ok(summaryIdx > -1 && summaryIdx < itemIdx, 'summary leads the item');
  assert.ok(itemIdx < dividerIdx, 'approval item sits above the divider');
  assert.ok(dividerIdx < usageIdx, 'usage/cost sits below the divider');
  assert.ok(usageIdx < footerIdx, 'footer is last');
});

// ── UI evidence gate (S2-T6) ────────────────────────────────────────────────

const uiItem = (extra = {}) => ({
  name: 'Fix the score badge wrap',
  summary: 'adjusted the badge width',
  branch: 'auto/score-badge-wrap-ab12',
  usd: 1.2,
  checks: ['tsc: PASS', 'next lint: PASS', 'next build: PASS'],
  approveUrl: 'https://broadwayscorecard.com/approve?x=1',
  rejectUrl: 'https://broadwayscorecard.com/reject?x=1',
  ui: true,
  ...extra,
});

test('a UI item with NO screenshots gets no approve link and says why', () => {
  const html = renderItem(uiItem());
  assert.ok(!html.includes('https://broadwayscorecard.com/approve?x=1'), 'approve link must be withheld');
  assert.ok(!/>Approve</.test(html), 'approve button must be absent');
  assert.ok(html.includes('could not take pictures of it'));
  assert.ok(html.includes('tap Reject'), 'gives an action the owner can actually take from the phone');
  assert.ok(html.includes('npm run preview-branch auto/score-badge-wrap-ab12'), 'gives a copy-pasteable command, not "open the branch"');
  assert.ok(html.includes('https://broadwayscorecard.com/reject?x=1'), 'reject stays available');
});

test('a UI item WITH screenshots keeps its approve link and lists them', () => {
  const html = renderItem(uiItem({ screenshots: ['data/audit/autonomous-ui/x/home-390.png', 'data/audit/autonomous-ui/x/home-1280.png'] }));
  assert.ok(html.includes('https://broadwayscorecard.com/approve?x=1'));
  assert.ok(html.includes('home-390.png') && html.includes('home-1280.png'));
  assert.ok(!html.includes('could not take pictures of it'));
});

test('a non-UI item is unaffected by the gate', () => {
  const html = renderItem(uiItem({ ui: false }));
  assert.ok(html.includes('https://broadwayscorecard.com/approve?x=1'));
  assert.ok(!html.includes('could not take pictures of it'));
});

// ── Acceptance recheck section (S3-T4) + report ordering (S4-T2/T3) ─────────

const RECHECK = {
  counts: { pass: 2, fail: 1, unverifiable: 1, skipped: 0 },
  lines: [
    'Fix the score badge: still works',
    'Byline recovery: its own check does not pass any more',
    'Email copy tweak: no way to check this automatically',
    'Venue sweep: still works',
  ],
};

test('recheck block states the counts and labels itself as watching only', () => {
  const html = renderRecheckBlock(RECHECK);
  assert.ok(html.includes('2 still work'));
  assert.ok(html.includes('1 no longer pass their own check'));
  assert.ok(html.includes("1 can't be checked automatically"));
  assert.ok(html.includes('still on trial'), 'a shadow signal must say it is a shadow signal');
  assert.ok(html.includes('You do not need to do anything'), 'and must say what the owner should do about it');
  assert.ok(html.includes('its own check does not pass any more'));
});

// The cards that used to disappear entirely (autonomous-recheck-core.js's
// bare `continue`) are counted, never listed — so the ONLY place the owner
// can see the class exists is this tally. If it stops rendering, the class is
// invisible again and nothing else would notice.
test('recheck block surfaces the had-no-check-to-run tally', () => {
  const html = renderRecheckBlock({ ...RECHECK, counts: { ...RECHECK.counts, noCriteria: 34 } });
  assert.ok(html.includes('34 had no check to run'));
  assert.ok(html.includes('2 still work'), 'the existing counts still render alongside it');
});

test('recheck block omits the tally when nothing was dropped', () => {
  assert.ok(!renderRecheckBlock(RECHECK).includes('had no check to run'));
  assert.ok(!renderRecheckBlock({ ...RECHECK, counts: { ...RECHECK.counts, noCriteria: 0 } }).includes('had no check to run'));
});

test('recheck block renders nothing when there is nothing to report', () => {
  assert.equal(renderRecheckBlock(null), '');
  assert.equal(renderRecheckBlock({ counts: {}, lines: [] }), '');
});

test('recheck block caps the visible lines and counts the rest', () => {
  const html = renderRecheckBlock({ counts: { pass: 8 }, lines: Array.from({ length: 8 }, (_, i) => `Card ${i}: still works`) });
  assert.ok(html.includes('Card 4: still works'));
  assert.ok(!html.includes('Card 5: still works'));
  assert.ok(html.includes('+3 more'));
});

test('email order: the tap items come BEFORE the divider, recheck and usage after', () => {
  const html = renderEmail({
    items: [{ name: 'Fix A', summary: 's', branch: 'auto/a', usd: 1, checks: [], approveUrl: 'https://x/a', rejectUrl: 'https://x/r' }],
    recheck: RECHECK,
    prunedCount: 4,
    stats: STATS,
    awaitingTotal: 1,
  });
  const iAction = html.indexOf('Fix A');
  const iDivider = html.indexOf('For your records');
  const iRecheck = html.indexOf('Finished work re-checked');
  const iUsage = html.indexOf('Monthly pace');
  assert.ok(iAction > 0 && iDivider > iAction, 'the approve item must be above the divider');
  assert.ok(iRecheck > iDivider, 'recheck is context, not action');
  assert.ok(iUsage > iRecheck, 'cost detail sits last');
});

test('the prune count line appears below the divider when a sweep closed tabs', () => {
  const html = renderEmail({ items: [], prunedCount: 3, stats: STATS, awaitingTotal: 0 });
  assert.ok(html.includes('Closed 3 finished tabs'));
  assert.ok(html.indexOf('Closed 3 finished tabs') > html.indexOf('For your records'));
});

test('no prune line when nothing was closed', () => {
  assert.ok(!renderEmail({ items: [], prunedCount: 0, stats: STATS, awaitingTotal: 0 }).includes('finished tab'));
  assert.ok(!renderEmail({ items: [], stats: STATS, awaitingTotal: 0 }).includes('finished tab'));
});

test('the more-awaiting counter names everything past the item cap', () => {
  const html = renderEmail({
    items: [{ name: 'A', branch: 'auto/a', usd: 0, checks: [], approveUrl: 'https://x/a', rejectUrl: 'https://x/r' }],
    moreAwaiting: 4, stats: STATS, awaitingTotal: 5,
  });
  assert.ok(html.includes('+4 more items awaiting approval'));
});

// ── Merged digest (card #364 — owner decision 2026-07-26: one scheduled
// morning email instead of the standalone BSC URGENT/Daily digest) ─────────

test('renderHealthDigestBlock: nothing to render without a snapshot', () => {
  assert.equal(renderHealthDigestBlock(null), '');
});

test('renderHealthDigestBlock: all-clear snapshot renders the calm header (v3)', () => {
  const html = renderHealthDigestBlock({ generatedAt: '2026-07-30T07:00:00Z', errors: [], warns: [], queued: [], passedCount: 27 });
  assert.match(html, /0 errors, 0 warnings/);
  assert.ok(!/Fix this/.test(html));
});
test('renderHealthDigestBlock: escalated URGENT snapshot shows the consecutive-day count (v3)', () => {
  const html = renderHealthDigestBlock({
    generatedAt: '2026-07-30T07:00:00Z', consecutiveErrorDays: 4,
    errors: [{ name: 'Test Suite red', message: 'x' }], warns: [], queued: [],
  });
  assert.match(html, /1 error, 0 warnings/);
  assert.match(html, /day 4 of consecutive errors/);
  assert.ok(html.includes('Automation queue'));
});
test('renderHealthDigestBlock v3: never renders a button, even when rows carry stale fixUrls', () => {
  const health = { errors: [{ name: 'A', message: 'x', fixUrl: 'https://broadwayscorecard.com/api/autonomous-action?action=dispatch' }], warns: [], queued: [] };
  const html = renderHealthDigestBlock(health);
  assert.ok(!/Fix this/.test(html), 'stale fixUrl on a row must not resurrect the button');
  assert.ok(html.includes('Automation queue'));
});
test('renderHealthDigestBlock: an error with no fixUrl renders with no Fix-this link (backward compatible)', () => {
  const html = renderHealthDigestBlock({
    subject: 'BSC Daily: 1 unresolved error',
    errors: [{ name: 'Data: cookie expiration', message: 'expired' }],
    warns: [],
  });
  assert.doesNotMatch(html, /Fix this →/);
});

test('dispatch-link: (b) a tampered signature is rejected', () => {
  const secret = 'test-secret';
  const exp = 1900000000;
  const conditionKey = 'health-check:Data: cookie expiration';
  const title = 'BSC Daily: Data: cookie expiration';
  const url = buildDispatchUrl({ conditionKey, title, exp, secret, baseUrl: 'https://x' });
  const sig = new URL(url).searchParams.get('sig');

  assert.equal(verifyDispatchSignature({ conditionKey, title, exp, secret, sig }), true);
  // tamper the conditionKey after the fact — same class of attack the
  // approve/reject/revert verifier guards against
  assert.equal(verifyDispatchSignature({ conditionKey: 'health-check:something-else', title, exp, secret, sig }), false);
  // tamper the signature itself
  const tampered = sig.slice(0, -1) + (sig.slice(-1) === '0' ? '1' : '0');
  assert.equal(verifyDispatchSignature({ conditionKey, title, exp, secret, sig: tampered }), false);
  // truncated-hex + junk suffix must not silently decode back to the valid sig
  assert.equal(verifyDispatchSignature({ conditionKey, title, exp, secret, sig: `${sig}JUNK` }), false);
  // wrong secret
  assert.equal(verifyDispatchSignature({ conditionKey, title, exp, secret: 'wrong-secret', sig }), false);
});

test('dispatch-link: description travels in the signed message — tampering it is caught too', () => {
  const secret = 'test-secret';
  const exp = 1900000000;
  const conditionKey = 'health-check:Sync: cast coverage';
  const title = 'BSC Daily: Sync: cast coverage';
  const url = buildDispatchUrl({ conditionKey, title, description: '29 empty cast: The Lost Boys', exp, secret, baseUrl: 'https://x' });
  const sig = new URL(url).searchParams.get('sig');
  const description = new URL(url).searchParams.get('description');
  assert.equal(description, '29 empty cast: The Lost Boys');
  assert.equal(verifyDispatchSignature({ conditionKey, title, description, exp, secret, sig }), true);
  // a swapped description must invalidate the signature — the dispatched
  // session's context (what to actually fix) is part of the signed payload,
  // not free-floating query-string text an attacker could rewrite.
  assert.equal(verifyDispatchSignature({ conditionKey, title, description: 'something else entirely', exp, secret, sig }), false);
});

// dispatch-link (c)/(d) repeat-tap dedupe tests moved with the logic to
// tests/unit/linear-dispatch-issue.test.mjs (pickCanonicalIssue, BRO-4718).

test('renderHealthDigestBlock: queued digest-router items render (never silently dropped after drainDigestQueue)', () => {
  const html = renderHealthDigestBlock({
    subject: 'BSC Daily: All clear (27/27 passed)', errors: [], warns: [], passedCount: 27,
    queued: [{ title: 'Credits: ScrapingDog', description: 'balance below 10%', severity: 'warning' }],
    generatedAt: '2026-07-26T06:50:00.000Z',
  });
  assert.match(html, /Credits: ScrapingDog/);
  assert.match(html, /balance below 10%/);
  assert.match(html, /as of 2026-07-26 06:50 UTC/);
});

test('renderHealthDigestBlock: a queued item url renders as a clickable link (regional go-live needs click-through)', () => {
  const html = renderHealthDigestBlock({
    subject: 'BSC Daily: All clear (27/27 passed)', errors: [], warns: [], passedCount: 27,
    queued: [{
      title: 'The Family Album @ La Jolla Playhouse — regional tryout live and scoring',
      description: 'Auto-promoted from an aggregator roundup.',
      severity: 'info',
      url: 'https://broadwayscorecard.com/show/the-family-album-regional-2026',
    }],
  });
  assert.match(html, /href="https:\/\/broadwayscorecard\.com\/show\/the-family-album-regional-2026"/);
  assert.match(html, /The Family Album @ La Jolla Playhouse/);
});

test('renderHealthDigestBlock: a non-http queued url is not rendered as a link (no javascript:/data: in the inbox)', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>x</script>', 'ftp://example.com/x', 42]) {
    const html = renderHealthDigestBlock({
      subject: 'BSC Daily: All clear (27/27 passed)', errors: [], warns: [], passedCount: 27,
      queued: [{ title: 'Sketchy', description: 'd', url: bad }],
    });
    assert.match(html, /Sketchy/, `title still renders for url=${String(bad)}`);
    assert.doesNotMatch(html, /<a href=/, `no anchor emitted for url=${String(bad)}`);
  }
});

test('renderHealthDigestBlock: a corrupted queued entry (null/malformed) is skipped, never crashes the render', () => {
  assert.doesNotThrow(() => renderHealthDigestBlock({
    subject: 'BSC Daily: All clear (27/27 passed)', errors: [], warns: [], passedCount: 27,
    queued: [null, { title: 'Real Alert', description: 'still shows' }, undefined],
  }));
  const html = renderHealthDigestBlock({
    subject: 'BSC Daily: All clear (27/27 passed)', errors: [], warns: [], passedCount: 27,
    queued: [null, { title: 'Real Alert', description: 'still shows' }, undefined],
  });
  assert.match(html, /Real Alert/);
});

test('healthIssueCount: sums errors + warns, 0 when absent', () => {
  assert.equal(healthIssueCount(null), 0);
  assert.equal(healthIssueCount({ errors: [{ name: 'a' }], warns: [{ name: 'b' }, { name: 'c' }] }), 3);
});

test('renderEmail: merged digest — site health block appears below the divider, errors bump "N things to look at"', () => {
  const health = {
    subject: 'BSC URGENT (day 3): 1 unresolved error',
    bannerText: '1 error',
    consecutiveErrorDays: 3,
    errors: [{ name: 'Data: cookie expiration', message: 'The Stage cookie expired' }],
    warns: [],
  };
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0, health });
  // v3 header dropped the "Site health:" prefix — the count line IS the header.
  assert.match(html, /1 error, 0 warnings/);
  assert.ok(html.indexOf('1 error, 0 warnings') > html.indexOf('For your records'), 'health block is below the divider, not above');
  assert.match(html, /1 thing to look at below/);
});

test('renderEmail: no health field renders no site-health block (backward compatible)', () => {
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0 });
  assert.ok(!html.includes('Site health:'));
});

// ── Named digest snapshots (card #497 — daily-digest.yml score-drift +
// opening-digest.yml — and card #511 — reddit-engagement-digest.js — folded
// in the same way #364 folded in site health) ──────────────────────────────

test('renderNamedDigestBlock: nothing to render without a snapshot', () => {
  assert.equal(renderNamedDigestBlock('r/Broadway', null), '');
});

test('renderDailyDigestBlock: renders label, banner text, items, and freshness stamp', () => {
  const html = renderDailyDigestBlock({
    subject: 'Daily Digest: 3 changes on 2026-07-26',
    bannerText: '3 changes',
    generatedAt: '2026-07-26T06:50:00.000Z',
    items: [
      { title: 'Hamilton', detail: 'Score 91 → 95' },
      { title: 'Some New Show', detail: 'New show added (broadway)', url: 'https://broadwayscorecard.com/show/x' },
    ],
    moreCount: 2,
  });
  assert.match(html, /Score drift: 3 changes/);
  assert.match(html, /Hamilton/);
  assert.match(html, /Score 91 → 95/);
  assert.match(html, /<a href="https:\/\/broadwayscorecard\.com\/show\/x"[^>]*>Some New Show<\/a>/);
  assert.match(html, /\+2 more/);
  assert.match(html, /as of 2026-07-26 06:50 UTC/);
});

test('renderDailyDigestBlock: html-escapes item fields', () => {
  const html = renderDailyDigestBlock({
    bannerText: 'x', items: [{ title: '<script>alert(1)</script>', detail: 'a & b' }],
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /a &amp; b/);
});

test('renderDailyDigestBlock: a corrupted item (null/malformed) is skipped, never crashes the render (ship-check finding)', () => {
  assert.doesNotThrow(() => renderDailyDigestBlock({
    bannerText: '2 changes', items: [null, { title: 'Real Show', detail: 'Score 80 → 82' }, undefined],
  }));
  const html = renderDailyDigestBlock({
    bannerText: '2 changes', items: [null, { title: 'Real Show', detail: 'Score 80 → 82' }, undefined],
  });
  assert.match(html, /Real Show/);
});

test('renderDailyDigestBlock: a non-http item url is not rendered as a link (no javascript:/data: in the inbox)', () => {
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>x</script>', 'ftp://example.com/x', 42]) {
    const html = renderDailyDigestBlock({
      bannerText: '1 change', items: [{ title: 'Sketchy', detail: 'd', url: bad }],
    });
    assert.match(html, /Sketchy/, `title still renders for url=${String(bad)}`);
    assert.doesNotMatch(html, /<a href=/, `no anchor emitted for url=${String(bad)}`);
  }
});

test('renderOpeningDigestBlock: nothing to render without a snapshot; label differs from daily digest', () => {
  assert.equal(renderOpeningDigestBlock(null), '');
  const html = renderOpeningDigestBlock({ bannerText: '2 needs help', items: [] });
  assert.match(html, /Opening radar: 2 needs help/);
});

test('renderEmail: both named digests render below the divider, alongside site health', () => {
  const dailyDigest = { bannerText: '3 changes', items: [{ title: 'Hamilton', detail: 'Score 91 → 95' }] };
  const openingDigest = { bannerText: '1 needs help', items: [{ title: 'Some Show', detail: 'Needs help: only 1 T1' }] };
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0, dailyDigest, openingDigest });
  assert.match(html, /Score drift: 3 changes/);
  assert.match(html, /Opening radar: 1 needs help/);
  assert.ok(html.indexOf('Score drift:') > html.indexOf('For your records'), 'daily digest is below the divider');
});

test('renderEmail: no dailyDigest/openingDigest fields render nothing (backward compatible)', () => {
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0 });
  assert.ok(!html.includes('Score drift:'));
  assert.ok(!html.includes('Opening radar:'));
});

test('renderRedditDigestBlock: renders label, banner text, items, and freshness stamp', () => {
  const html = renderRedditDigestBlock({
    subject: 'r/Broadway — 2 threads for you',
    bannerText: '2 threads',
    generatedAt: '2026-07-26T06:00:00.000Z',
    items: [
      { title: 'Best seats for Hamilton?', detail: 'The mezzanine center front averages...', url: 'https://reddit.com/r/Broadway/abc' },
      { title: 'Worth seeing Oh Mary?', detail: 'Critics loved it, 91/100 average' },
    ],
    moreCount: 1,
  });
  assert.match(html, /r\/Broadway: 2 threads/);
  assert.match(html, /Worth seeing Oh Mary\?/);
  assert.match(html, /Critics loved it, 91\/100 average/);
  assert.match(html, /<a href="https:\/\/reddit\.com\/r\/Broadway\/abc"[^>]*>Best seats for Hamilton\?<\/a>/);
  assert.match(html, /\+1 more/);
  assert.match(html, /as of 2026-07-26 06:00 UTC/);
});

test('renderRedditDigestBlock: html-escapes item fields', () => {
  const html = renderRedditDigestBlock({
    bannerText: 'x', items: [{ title: '<script>alert(1)</script>', detail: 'a & b' }],
  });
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /a &amp; b/);
});

test('renderRedditDigestBlock: a corrupted item (null/malformed) is skipped, never crashes the render', () => {
  assert.doesNotThrow(() => renderRedditDigestBlock({
    bannerText: '2 threads', items: [null, { title: 'Real Thread', detail: 'Draft reply text' }, undefined],
  }));
  const html = renderRedditDigestBlock({
    bannerText: '2 threads', items: [null, { title: 'Real Thread', detail: 'Draft reply text' }, undefined],
  });
  assert.match(html, /Real Thread/);
});

test('renderEmail: redditDigest renders below the divider, alongside site health', () => {
  const health = { bannerText: '0 errors, 0 warnings', errors: [], warns: [] };
  const redditDigest = { bannerText: '1 thread', items: [{ title: 'Some Thread', detail: 'Draft reply' }] };
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0, health, redditDigest });
  assert.match(html, /r\/Broadway: 1 thread/);
  assert.ok(html.indexOf('r/Broadway:') > html.indexOf('For your records'), 'reddit digest is below the divider');
});

test('renderEmail: no redditDigest field renders nothing (backward compatible)', () => {
  const html = renderEmail({ items: [], stats: STATS, awaitingTotal: 0 });
  assert.ok(!html.includes('r/Broadway:'));
});

// ── attachHealthFixUrls (card #634 regression guard) ────────────────────────
// The Fix-this buttons were wired into autonomous-email.js only. When the
// autonomous loop was paused (task #599) that sender stopped running, so the
// buttons reached ZERO delivered emails while the owner's actual daily send
// (send-morning-digest.js) printed "Fix needed: …" rows with nothing to tap.
// These lock the shared helper both senders now call.

test('attachHealthFixUrls: every named row — warnings included — gets a verifiable signed URL', () => {
  const health = {
    errors: [{ name: 'Sync: cast coverage', message: 'stale 3d' }, { name: 'SEO: health', message: '' }],
    warns: [{ name: 'a warning' }],
  };
  const exp = 1893456000;
  const n = attachHealthFixUrls({ health, exp, secret: 's3cret', baseUrl: 'https://broadwayscorecard.com' });
  // 3, not 2: warnings get buttons too (owner escalation 2026-08-01 — the
  // errors-only version shipped a digest with 1 tappable row and 13 dead
  // ones). A warning is either noise, and does not belong in the email, or
  // work, and needs a button — there is no third category. dispatch-link.js's
  // attachHealthFixUrls comment is the contract this asserts.
  assert.equal(n, 3);
  for (const e of [...health.errors, ...health.warns]) {
    assert.ok(e.fixUrl, `${e.name} got a fixUrl`);
    const u = new URL(e.fixUrl);
    assert.equal(u.searchParams.get('action'), 'dispatch');
    // conditionKey convention must match health-check.js's routeAlert so a tap
    // dedups onto the already-open card instead of filing a second one.
    assert.equal(u.searchParams.get('conditionKey'), `health-check:${e.name}`);
    assert.ok(verifyDispatchSignature({
      conditionKey: u.searchParams.get('conditionKey'),
      title: u.searchParams.get('title'),
      description: u.searchParams.get('description') || '',
      exp, secret: 's3cret', sig: u.searchParams.get('sig'),
    }), `${e.name} signature verifies`);
  }
});

test('attachHealthFixUrls: no secret attaches nothing and does not throw (digest still sends)', () => {
  const health = { errors: [{ name: 'X', message: 'y' }], warns: [] };
  assert.equal(attachHealthFixUrls({ health, exp: 1, secret: '', baseUrl: 'https://x.com' }), 0);
  assert.equal(attachHealthFixUrls({ health, exp: 1, secret: 'k', baseUrl: '' }), 0);
  assert.ok(!health.errors[0].fixUrl);
});

test('attachHealthFixUrls: missing/!malformed health is a no-op, never a crash', () => {
  assert.equal(attachHealthFixUrls({ health: null, exp: 1, secret: 'k', baseUrl: 'https://x.com' }), 0);
  assert.equal(attachHealthFixUrls({ health: {}, exp: 1, secret: 'k', baseUrl: 'https://x.com' }), 0);
  const health = { errors: [null, { message: 'no name' }, { name: 'ok' }] };
  assert.equal(attachHealthFixUrls({ health, exp: 1, secret: 'k', baseUrl: 'https://x.com' }), 1);
});

test('v3: renderHealthDigestBlock renders NO buttons and reports every row in the autofix block', () => {
  const health = { errors: [{ name: 'A broke', message: 'x' }], warns: [{ name: 'B drifting', message: 'y' }], queued: [] };
  const html = renderHealthDigestBlock(health, [
    { name: 'A broke', state: 'dispatched', taskId: 42 },
    { name: 'B drifting', state: 'queued', taskId: null },
  ]);
  assert.ok(!/Fix this/.test(html), 'no Fix-this buttons in Digest v3');
  assert.ok(html.includes('Automation queue'));
  assert.doesNotMatch(html, /#42/);
});

// BRO-286 replaced the autofix block's header: "Being fixed automatically —
// nothing for you to do" claimed a fix was underway on faith, which is exactly
// the lie tasks #1311/#1220 were filed against (the launch is detached, so
// whether it RAN is only knowable next day). Three assertions in this suite
// still pinned the retired phrasing and went red on main when the header
// changed. Assert the block by its stable name AND assert the retired claim
// never comes back, so a future prose edit can't quietly restore it.
test('autofix block never claims a fix is underway on faith (#1311/#1220 regression guard)', () => {
  const health = { errors: [{ name: 'A broke', message: 'x' }], warns: [], queued: [] };
  for (const rows of [
    null,
    [{ name: 'A broke', state: 'dispatched', taskId: 'linear:BRO-42' }],
    [{ name: 'A broke', state: 'queued', taskId: null }],
  ]) {
    const html = renderHealthDigestBlock(health, rows);
    assert.ok(html.includes('Automation queue'), 'autofix block must render');
    assert.ok(!/Being fixed automatically/.test(html),
      'retired header restored — it asserts a fix is running before anything proves it ran');
    assert.ok(!/nothing for you to do/i.test(html),
      'retired "nothing for you to do" claim restored');
    // Codex review (2026-08-12): asserting only the block NAME lets a future
    // edit drop the honest half of the header and still pass. Pin the clause
    // that carries the actual honesty contract — the claim is bounded to
    // "launched", with verification deferred to the next day's digest.
    assert.match(html, /filed and launched/,
      'header lost the "filed and launched" bound — it must not claim more than a launch');
    assert.match(html, /tomorrow’s digest verifies/,
      'header lost the deferred-verification clause, which is what makes the claim honest');
  }
});

// Task #1220/BRO-230: the previous test proves the header is bounded to
// "launched" when the loop's OWN health is unknown/fine. This suite proves
// the other half — that bound must downgrade further, to an explicit dead-
// loop warning, once health-check.js's own "Autofix: jobs actually
// succeeding" row (autofix-effectiveness.js) has already proven the loop
// dead. Without this, the 2026-08-10 incident (13 near-identical mornings
// under an unconditional "being fixed" banner) recurs verbatim under the
// renamed BRO-286 header — "filed and launched" is just as false as "being
// fixed automatically" when nothing the fleet launches ever reports back.
test('autofixLoopDeadMessage: null when the effectiveness row is absent or healthy', () => {
  assert.equal(autofixLoopDeadMessage(null), null);
  assert.equal(autofixLoopDeadMessage({}), null);
  assert.equal(autofixLoopDeadMessage({ errors: [], warns: [] }), null);
  // A pass/warn outcome from the effectiveness check lives in health.warns,
  // never health.errors (health-check.js only escalates to 'error' on a
  // proven-dead loop) — a warn-tier row here must not trip the dead banner.
  assert.equal(autofixLoopDeadMessage({
    errors: [], warns: [{ name: AUTOFIX_EFFECTIVENESS_CHECK_NAME, message: 'fails more than it fixes' }],
  }), null);
  // A same-named row from a DIFFERENT check must not accidentally match.
  assert.equal(autofixLoopDeadMessage({ errors: [{ name: 'Some other check', message: 'x' }] }), null);
});

test('autofixLoopDeadMessage: returns the effectiveness message when the loop is DEAD', () => {
  const msg = 'Auto-fix loop is DEAD: 12 job(s) launched in the last 7d, 0 reported back, 0 succeeded.';
  const got = autofixLoopDeadMessage({
    errors: [{ name: AUTOFIX_EFFECTIVENESS_CHECK_NAME, message: msg }],
    warns: [],
  });
  assert.equal(got, msg);
});

test('renderAutofixBlock: "Cron failed:" and "Workflow repeat-failure:" for the SAME workflow collapse to one line (BRO-232 S4)', () => {
  const rows = [
    { name: 'Cron failed: Test Suite', state: 'dispatched', taskId: 'linear:BRO-500' },
    { name: 'Workflow repeat-failure: Test Suite', state: 'dispatched', taskId: 'linear:BRO-500' },
  ];
  const out = renderAutofixBlock(rows);
  const occurrences = (out.match(/The automated &quot;Test Suite&quot; job keeps failing|The automated "Test Suite" job keeps failing/g) || []).length;
  assert.equal(occurrences, 1, 'must render ONE line for the family, not two, since both track the same Linear issue');
  assert.match(out, /×2/, 'must show the ×2 dup count so the owner knows two checks fired on this one issue');
});

test('renderAutofixBlock: folded land branches are counted as branches (BRO-6475)', () => {
  const rows = [{
    name: 'Landing blocked: unit-tests-node red on land/bro-1-a',
    title: 'BSC Daily: Landing blocked: unit-tests-node red',
    state: 'queued',
    affectedNoun: 'branches',
    affected: [
      { name: 'Landing blocked: unit-tests-node red on land/bro-1-a', message: 'a', conditionKey: 'land:land/bro-1-a' },
      { name: 'Landing blocked: unit-tests-node red on land/bro-2-b', message: 'b', conditionKey: 'land:land/bro-2-b' },
    ],
  }];
  const out = renderAutofixBlock(rows);
  assert.match(out, /\(2 branches\)/);
  assert.doesNotMatch(out, /shows\)/);
});

test('renderAutofixBlock: a BRO-3427 folded row shows the condition + fold count, not one arbitrary show', () => {
  const rows = [{
    name: "Stale 'upcoming' tag on Show A",
    title: "BSC Daily: Stale 'upcoming' tag",
    state: 'dispatched',
    taskId: 'linear:BRO-600',
    affected: [
      { name: "Stale 'upcoming' tag on Show A", message: 'a' },
      { name: "Stale 'upcoming' tag on Show B", message: 'b' },
      { name: "Stale 'upcoming' tag on Show C", message: 'c' },
    ],
  }];
  const out = renderAutofixBlock(rows);
  assert.match(out, /\(3 shows\)/, 'must show the fold count');
  assert.doesNotMatch(out, /on Show A/, 'must not single out the first folded show by name');
});

test('renderAutofixBlock: dead-loop message overrides the "filed and launched" header with an honest warning', () => {
  const rows = [{ name: 'Some issue', state: 'dispatched', taskId: 1 }];
  const normal = renderAutofixBlock(rows);
  assert.match(normal, /filed and launched/);

  const dead = renderAutofixBlock(rows, 'Auto-fix loop is DEAD: 0 of 12 succeeded.');
  assert.doesNotMatch(dead, /filed and launched/,
    'must not still claim "filed and launched" once the loop is proven dead');
  assert.match(dead, /DEAD/);
  assert.match(dead, /Auto-fix loop is DEAD: 0 of 12 succeeded\./,
    'the actual effectiveness-check message must surface, not a generic placeholder');
});

// Task #1641 regression: "T1 Coverage Scoreboard" and "Deployed coverage" are
// pure internal telemetry (owner mandate 2026-08-02) that queuedForAutofix in
// send-morning-digest.js was folding into autofixRows UNFILTERED — the
// QUEUED_TELEMETRY_BLOCKLIST only ever guarded the "Needs your attention"
// display path, so these two headings leaked into the "Automation queue"
// block on every digest for two weeks. Guard both layers: the shared queued
// filter, and renderAutofixBlock's own defense-in-depth check.
test('filterForbiddenQueued: strips T1 Coverage Scoreboard / Deployed coverage rows, keeps everything else', () => {
  const queued = [
    { title: 'T1 Coverage Scoreboard', description: 'broadway: 92%' },
    { title: 'Deployed coverage — the site is serving stale coverage' },
    { title: 'Scraping spend over budget: brightdata $7 > $2.5' },
    null,
  ];
  const out = filterForbiddenQueued(queued);
  assert.deepEqual(out.map(q => q.title), ['Scraping spend over budget: brightdata $7 > $2.5']);
});

test('renderAutofixBlock: never renders a forbidden-heading row even if a caller builds autofixRows from an unfiltered source', () => {
  const rows = [
    { name: 'T1 Coverage Scoreboard', state: 'queued', taskId: null },
    { name: 'Deployed coverage — the site is serving stale coverage', state: 'queued', taskId: null },
    { name: 'Scraping spend over budget', state: 'queued', taskId: null },
  ];
  const out = renderAutofixBlock(rows);
  assert.doesNotMatch(out, /T1 Coverage Scoreboard/, 'deleted by the 2026-08-02 owner mandate — must never render');
  assert.doesNotMatch(out, /Deployed coverage/, 'deleted by the 2026-08-02 owner mandate — must never render');
  assert.match(out, /Scraping spend over budget/, 'a real row must still render');
});

test('renderHealthDigestBlock: threads the fleet-wide dead-loop signal into the Automation queue header', () => {
  const health = {
    errors: [
      { name: AUTOFIX_EFFECTIVENESS_CHECK_NAME, message: 'Auto-fix loop is DEAD: 0 of 8 succeeded in the last 7d.' },
    ],
    warns: [],
    queued: [],
  };
  const html = renderHealthDigestBlock(health, [
    { name: AUTOFIX_EFFECTIVENESS_CHECK_NAME, state: 'dispatched', taskId: 99 },
  ]);
  assert.match(html, /auto-fix loop looks DEAD/i);
  assert.match(html, /Auto-fix loop is DEAD: 0 of 8 succeeded/);
  assert.doesNotMatch(html, /Automation queue.{0,40}filed and launched/s,
    'the "filed and launched" promise must not survive once the fleet-wide check says otherwise');
});

// Codex adversarial review (task #1220/BRO-230): health-check.js runs ONLY in
// GitHub Actions, where digest-autofix-ledger.jsonl is a per-machine file
// that doesn't exist in the checkout — so health.errors can never carry this
// check's row in steady state; a caller that reads the ledger LOCALLY (same
// machine as the dispatch loop) must be able to override the health-derived
// signal. This locks in that the 3rd param wins even when health.errors says
// nothing is wrong (the case that will actually occur in production).
test('renderHealthDigestBlock: explicit loopDeadMessage override wins even when health.errors is silent (local-ledger read beats CI-blind health snapshot)', () => {
  const health = { errors: [{ name: 'Some other check', message: 'x' }], warns: [], queued: [] };
  const html = renderHealthDigestBlock(
    health,
    [{ name: 'Some other check', state: 'dispatched', taskId: 1 }],
    'Auto-fix loop is DEAD: 12 job(s) launched, 0 reported back.',
  );
  assert.match(html, /auto-fix loop looks DEAD/i);
  assert.match(html, /12 job\(s\) launched, 0 reported back/);
  assert.doesNotMatch(html, /Automation queue.{0,40}filed and launched/s);
});
// ── BRO-5433: one ask, one line ─────────────────────────────────────────────
test('buildOwnerView: a health row citing a decision card already shown is not counted twice', () => {
  const mezz = { name: 'Mezzanine: token', title: 'Mezzanine token expired', description: 'Renew it. Tracked in BRO-5235.', decision: true };
  const other = { name: 'Other: ask', title: 'Pick a vendor', description: 'See BRO-9999.', decision: true };
  const needsYou = { items: [{ title: 'BRO-5235: renew the Mezzanine token', url: 'https://linear.app/x/issue/BRO-5235' }] };
  const v = buildOwnerView({ health: { errors: [], warns: [], queued: [mezz, other] }, needsYou });
  assert.deepEqual(v.decisionQueued.map((q) => q.name), ['Other: ask']);
  assert.equal(v.decisions, 2); // the remaining health row + the card
  // Near miss: BRO-52350 contains the digits of BRO-5235 but is a different card.
  const near = buildOwnerView({ health: { errors: [], warns: [], queued: [{ ...mezz, description: 'See BRO-52350.' }] }, needsYou });
  assert.equal(near.decisionQueued.length, 1);
  // No decision card shown: nothing is deduped.
  assert.equal(buildOwnerView({ health: { errors: [], warns: [], queued: [mezz] } }).decisionQueued.length, 1);
});

// ── BRO-5481: user-feedback receipts are told, never counted as decisions ───

const RECEIPT = {
  conditionKey: 'feedback-outcomes:a,b',
  title: 'User feedback: 4 messages handled',
  description: 'All of them are being handled automatically. Nothing needs you.',
  severity: 'info', url: 'https://example.com/run/1', decision: false, info: true,
  decisionPrompt: null, model: null, tracked: null,
  fields: [{ name: 'Submissions', value: '4' }, { name: 'Need you', value: '0' }],
};
const REAL_DECISION = {
  conditionKey: 'budget:raise', title: 'Raise the scraper budget?', description: 'Judgment call.',
  severity: 'warn', url: null, decision: true, info: false, decisionPrompt: 'Raise or cut spend', fields: [],
};

test('buildOwnerView: info receipts stay out of the decisions count, with and without autofix rows', () => {
  const health = { errors: [], warns: [], queued: [RECEIPT] };
  for (const autofixRows of [null, []]) {
    const view = buildOwnerView({ health, autofixRows });
    assert.equal(view.decisions, 0);
    assert.equal(view.decisionQueued.length, 0);
    assert.equal(view.otherQueued.length, 0);
    assert.equal(view.infoQueued.length, 1);
  }
  const mixed = buildOwnerView({ health: { errors: [], warns: [], queued: [RECEIPT, REAL_DECISION] }, autofixRows: null });
  assert.equal(mixed.decisions, 1);
});

test('renderOwnerTopBlock: a receipt is one plain FYI line, no decision heading, no button', () => {
  const view = buildOwnerView({ health: { errors: [], warns: [], queued: [{ ...RECEIPT, actionUrl: 'https://x/dispatch' }] }, autofixRows: [] });
  const html = renderOwnerTopBlock(view, { decisionBlocksHtml: renderNeedsAttentionBlock(view.decisionQueued) });
  assert.match(html, /User feedback: 4 messages came in, all handled automatically\./);
  assert.match(html, /Nothing needs your attention/);
  assert.doesNotMatch(html, /decision[s]? for you|Dispatch a fix|Needs your attention</);
});

test('a row flagged both decision and info stays a decision', () => {
  const view = buildOwnerView({ health: { errors: [], warns: [], queued: [{ ...RECEIPT, decision: true }] }, autofixRows: null });
  assert.equal(view.decisions, 1);
  assert.equal(view.infoQueued.length, 0);
});

test('composeDigestEmail end to end: receipt is told, not counted, not dispatched, no button', () => {
  const { composeDigestEmail, buildSubject } = require('../send-morning-digest.js');
  const { planAutofix, runAutofix, keepDecisionQueued } = require('./digest-autofix.js');
  const health = { errors: [], warns: [], queued: [{ ...RECEIPT }, { ...REAL_DECISION }], generatedAt: '2026-10-16T05:00:00Z' };
  const dispatched = [];
  const plan = planAutofix({ health, tasks: [], today: '2026-10-16', queued: health.queued });
  assert.deepEqual(plan.map((r) => r.state).sort(), ['decision', 'info']);
  const autofixRows = runAutofix({ plan, dryRun: false, log: () => {}, dispatchFn: (r) => dispatched.push(r), concurrencyCap: 3, ledgerPath: path.join(os.tmpdir(), `bro5481-ledger-${process.pid}.jsonl`) });
  assert.equal(dispatched.length, 0, 'no fix session for a receipt');
  health.queued = keepDecisionQueued(health.queued, autofixRows);
  const sections = { health };
  const { subject, html } = composeDigestEmail({ sections, autofixRows, now: new Date('2026-10-16T06:00:00Z') });
  assert.match(subject, /1 decision for you/);
  assert.match(html, /1 decision for you/);
  assert.match(html, /User feedback: 4 messages came in, all handled automatically\./);
  assert.equal((html.match(/Dispatch a fix/g) || []).length <= 1, true);
  assert.doesNotMatch(buildSubject({ health: { ...health, queued: [RECEIPT] }, autofixRows: [] }), /decision/);
});

// BRO-9530 (Tom, Dec 18: "Are these actually getting fixed? I get worried when it says 3 days")
test('handled problems are listed by name and age; old ones are marked; the watch line is plain', () => {
  const m = require('./autonomous-email-render.js');
  const html = m.renderHandledList({ visitorHandledItems: [
    { plain: 'A scheduled job has failed on every run', since: 'Dec 13', sinceDays: 5 },
    { plain: 'A critic who reviews nearly every opening has no review of a new show yet', since: 'Nov 9', sinceDays: 39 },
    { plain: 'New today', since: 'Dec 18', sinceDays: 0 },
  ] });
  assert.match(html, /A scheduled job has failed on every run <span[^>]*>\(since Dec 13\)/);
  assert.match(html, /\(since Nov 9, taking a while\)/);
  assert.match(html, /New today <span[^>]*>\(since today\)/);
  assert.match(m.renderHandledList({ visitorHandledItems: [{ plain: 'Unknown age', since: null, sinceDays: null }] }), /• Unknown age<\/div>/);
  assert.match(m.renderHandledList({ visitorHandledItems: [{ plain: 'Week old', since: 'Dec 11', sinceDays: 7 }] }), /\(since Dec 11, taking a while\)/);
  assert.doesNotMatch(m.renderHandledList({ visitorHandledItems: [{ plain: 'Six days', since: 'Dec 12', sinceDays: 6 }] }), /taking a while/);
  assert.equal(m.renderHandledList({ visitorHandledItems: [] }), '');
  const many = m.renderHandledList({ visitorHandledItems: Array.from({ length: 7 }, (_, k) => ({ plain: `P${k}`, since: 'Dec 1', sinceDays: k })) });
  assert.match(many, /\+2 more in the attached report/);
  assert.ok(many.indexOf('P6') < many.indexOf('P5'), 'oldest first');
  assert.doesNotMatch(many, />• P0</);
  assert.match(m.settlingLine(4), /^4 possible problems showed up in the last day or two\. They are not listed yet because most clear on their own; any still there after 3 days gets a fix started automatically\.$/);
  assert.doesNotMatch(m.settlingLine(1) + m.settlingLine(3), /—/);
});

test('a job still failing in one step is not listed as cleared because another step recovered (BRO-9530)', () => {
  const m = require('./autonomous-email-render.js');
  const nowMs = Date.parse('2026-12-18T12:45:00Z');
  const health = { errors: [{ name: 'Workflow repeat-failure: Rebuild Reviews Data / rebuild / Step B', message: 'x', firstSeen: '2026-12-10T00:00:00Z' }], warns: [],
    cleared: { 'Workflow repeat-failure: Rebuild Reviews Data / rebuild / Step A': { at: '2026-12-18T06:00:00Z', firstSeen: '2026-12-01T00:00:00Z', status: 'error' } } };
  const v = m.buildOwnerView({ health, autofixRows: [], nowMs });
  assert.deepEqual(v.cleared, []);
});

test('job and critic rows name the job, critic and show in plain words (BRO-9530)', () => {
  const m = require('./autonomous-email-render.js');
  const line = m.plainHealthLine;
  assert.equal(line('Workflow repeat-failure: Rebuild Reviews Data / Rebuild reviews.json / Auto-trigger consensus update if needed'), 'The automated "Rebuild Reviews Data" job keeps failing');
  assert.equal(line('Cron failed: Rebuild Reviews Data'), line('Workflow repeat-failure: Rebuild Reviews Data / rebuild / Step'), 'both families collapse to one line');
  assert.equal(line('Cron: failing every scheduled run', '1 of 140 scheduled workflow(s) failed their last scheduled runs (3 in a row, 2 for weekly crons): lane-recording-import.yml (5+ in a row, last 2026-12-17). 2 disabled on purpose, skipped: audit-provisional-venues.yml, check-corpus-drift.yml.'), 'The scheduled "lane recording import" job has failed on every run');
  const critics = '2 usual-critic review(s) the automatic search could not settle (11 more still being searched for automatically): The Times (UK) on Iphigenie en Tauride - English National Opera: no review on the site, and the automatic searches could not settle it. TheaterMania on Other Bodies: no review on the site, and we have a copy on file, but it never made it onto the site.';
  assert.equal(line('Quality: expected critics missing', critics), 'No review yet from The Times (UK) on Iphigenie en Tauride - English National Opera, or TheaterMania on Other Bodies');
  assert.equal(line('Quality: expected critics missing', critics.replace(/^2/, '5')), 'No review yet from The Times (UK) on Iphigenie en Tauride - English National Opera, or TheaterMania on Other Bodies (and 3 more like it)');
  assert.equal(line('Data freshness: shows missing poster/synopsis/tickets', '44 open show(s) missing critical data — auto-fill from the standard image/synopsis/ticket pipelines.'), '44 open shows are missing a poster, synopsis, or ticket link');
  assert.equal(line('Data quality: cv-wrongproduction lifetime sweep', '2 NEW unhandled CV.wrongProduction review(s) since last run (2 total across 2 show(s), 24h ago)'), '2 reviews across 2 shows may belong to a different production');
  assert.equal(line('Data quality: cv-wrongproduction lifetime sweep', '1 NEW unhandled CV.wrongProduction review(s) since last run (6 total across 4 show(s), 24h ago)'), '6 reviews across 4 shows may belong to a different production');
  assert.equal(line('Quality: expected critics missing', '1 usual-critic review(s) the automatic search could not settle: N.Y. Post on Cats: The Jellicle Ball: no review on the site.'), 'No review yet from N.Y. Post on Cats: The Jellicle Ball');
  assert.equal(line('Quality: expected critics missing', 'garbled'), 'A critic who reviews nearly every opening has no review of a new show yet');
});

test('autofix status omits card identifiers and internal model names', () => {
  const html = renderHealthDigestBlock([], [{ name: 'A problem', state: 'dispatched', taskId: 'linear:BRO-1234', attempt: 2, model: 'Codex' }]);
  assert.doesNotMatch(html, /BRO-1234|Codex/);
});
