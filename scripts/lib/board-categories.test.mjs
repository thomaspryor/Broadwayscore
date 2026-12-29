import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const bc = require('./board-categories.js');
const { AUTO_FILED_MARKER } = require('./linear-drain-parked.js');

const NOW = new Date('2026-10-27T12:00:00Z');
const VERIFY = '## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs';

let seq = 0;
function card(over = {}) {
  seq++;
  return {
    identifier: `BRO-${seq}`,
    title: `Card ${seq}`,
    priority: 3,
    url: `https://linear.app/x/BRO-${seq}`,
    createdAt: '2026-10-01T00:00:00Z',
    updatedAt: '2026-10-01T00:00:00Z',
    state: { name: 'Todo', type: 'unstarted' },
    labels: { nodes: [] },
    comments: { nodes: [] },
    description: VERIFY,
    ...over,
  };
}
const withDesc = (extra, over = {}) => card({ description: `${VERIFY}\n${extra}`, ...over });
// BRO-8861: "waiting on your answer" means the owner emailer would send the block, so fixtures carry the full template.
const full = (q) => `DECISION NEEDED: ${q}\nWhy this is your call: it is a taste call.\nOption A - Yes: it changes / nothing breaks.\nOption B - No: nothing changes / the work waits.\nMy recommendation: A because it is cheap.\nDefault: nothing changes.`;
const STATUS = new Map();
const categoryOf = (issue) => bc.categorizeBoard([issue], { now: NOW, lastRecheckStatusById: STATUS }).cards[0].category;

// One fixture per category, in table order.
const FIXTURES = {
  'waiting-owner': () => withDesc(full('Ship the new homepage or keep the old one?')),
  'owner-question-unclear': () => withDesc('DECISION NEEDED: Ship the new homepage or keep the old one?'),
  'being-worked': () => card({ state: { name: 'In Progress', type: 'started' }, updatedAt: '2026-10-27T10:00:00Z' }),
  'started-idle': () => card({ state: { name: 'In Progress', type: 'started' } }),
  'dated-future': () => withDesc('RECHECK-AFTER: 2026-11-05', { state: { name: 'Paused', type: 'backlog' } }),
  'dated-past-failed': () => { const c = withDesc('RECHECK-AFTER: 2026-10-20', { state: { name: 'Paused', type: 'backlog' } }); STATUS.set(c.identifier, 'fail'); return c; },
  'dated-past': () => withDesc('RECHECK-AFTER: 2026-10-20', { state: { name: 'Paused', type: 'backlog' } }),
  'parked-real-block': () => withDesc('PARKED: needs an API key from the vendor'),
  'parked-automatic': () => card({ title: 'BSC Daily estimate check failed', description: `${VERIFY}\nPARKED: estimate drift` }),
  'parked-owner-wording': () => withDesc('PARKED: needs owner decision'),
  'mac-lane': () => withDesc('MAC-ONLY: needs the Mac Studio (launchd job)'),
  'parked-no-reason': () => card({ state: { name: 'Backlog', type: 'backlog' } }),
  'parked-prose-wait': () => withDesc('PARKED: waits for 2 weeks of hit data'),
  'parked-other': () => withDesc('PARKED: waiting for upstream fix'),
  paused: () => card({ state: { name: 'Paused', type: 'backlog' } }),
  ready: () => card(),
  'cooling-off': () => card({ updatedAt: '2026-10-27T11:00:00Z' }),
  // BRO-7880: a NOT-BEFORE hold still ahead.
  scheduled: () => card({ description: `NOT-BEFORE: 2099-01-01T00:00:00Z\n${VERIFY}` }),
  'codex-bounced': () => card({ comments: { nodes: [{ body: '<!-- codex-runner-bounced -->\nCodex could not finish this.', createdAt: '2026-10-26T00:00:00Z' }] } }),
  'owner-gated-no-question': () => withDesc('Owner must decide whether to keep this.'),
  'needs-safe-check': () => card({ description: 'No check written yet.' }),
  other: () => card({ priority: 0 }),
};

test('the fixtures cover every category exactly once', () => {
  assert.deepEqual(Object.keys(FIXTURES), bc.CATEGORIES.map((c) => c.key));
});

for (const [key, make] of Object.entries(FIXTURES)) {
  test(`fixture lands in ${key}`, () => {
    assert.equal(categoryOf(make()), key);
  });
}

test('automatic park: the alert router marker counts as automatic', () => {
  const issue = card({ description: `PARKED: auto-filed ${AUTO_FILED_MARKER}\n${VERIFY}` });
  assert.equal(categoryOf(issue), 'parked-automatic');
});

test('overlap: a Paused card with a future date is dated exclusively and Paused in overlap', () => {
  const issue = withDesc('RECHECK-AFTER: 2026-11-05', { state: { name: 'Paused', type: 'backlog' } });
  const r = bc.categorizeBoard([issue], { now: NOW });
  const row = (k) => r.categories.find((c) => c.key === k);
  assert.equal(r.cards[0].category, 'dated-future');
  assert.equal(row('dated-future').exclusive, 1);
  assert.equal(row('paused').exclusive, 0);
  assert.equal(row('paused').overlap, 1);
  assert.deepEqual(r.cards[0].traits, ['dated-future', 'paused']);
});

test('a date stamp on today counts as future (stamp on or after today)', () => {
  assert.equal(categoryOf(withDesc('RECHECK-AFTER: 2026-10-27', { state: { name: 'Paused', type: 'backlog' } })), 'dated-future');
});

test('an answered question does not count as waiting on the owner', () => {
  const issue = withDesc('ANSWERED by the owner: Ship the new homepage or keep the old one? -> ship it');
  assert.notEqual(categoryOf(issue), 'waiting-owner');
});

test('an OWNER-CLEARED comment lifts the wait', () => {
  const issue = withDesc(full('Ship the new homepage or keep the old one?'), {
    comments: { nodes: [{ body: 'OWNER-CLEARED: go with the new one', createdAt: '2026-10-26T00:00:00Z' }] },
  });
  assert.notEqual(categoryOf(issue), 'waiting-owner');
});

test('invariant: exclusive counts add up to the open count across a mixed board', () => {
  const board = [...Object.values(FIXTURES).map((f) => f()), ...Object.values(FIXTURES).map((f) => f())];
  const r = bc.categorizeBoard(board, { now: NOW, lastRecheckStatusById: STATUS });
  assert.equal(r.open, board.length);
  assert.equal(r.categories.reduce((a, c) => a + c.exclusive, 0), board.length);
  assert.equal(r.totals.exclusive, board.length);
  for (const c of r.categories) {
    assert.equal(c.exclusive, 2, c.key);
    assert.ok(c.overlap >= c.exclusive, c.key);
    assert.equal(Object.values(c.byPriority).reduce((a, b) => a + b, 0), c.exclusive, c.key);
  }
});

test('invariant: a card that throws lands in Other instead of breaking the sum', () => {
  const bad = card();
  Object.defineProperty(bad, 'description', { get() { throw new Error('boom'); } });
  const r = bc.categorizeBoard([bad, card()], { now: NOW });
  assert.equal(r.cards[0].category, 'other');
  assert.match(r.cards[0].reason, /categorize-error: boom/);
  assert.equal(r.totals.exclusive, 2);
});

test('answeredCheck says whether the answer-link secret was available', () => {
  assert.equal(bc.categorizeBoard([], { now: NOW }).answeredCheck, 'answered-line-only');
  assert.equal(bc.categorizeBoard([], { now: NOW, secret: 's' }).answeredCheck, 'full');
});

test('important and stuck: Urgent or High that nobody is on', () => {
  const stuck = card({ priority: 1, title: 'Prod is down' });
  const worked = card({ priority: 1, state: { name: 'In Progress', type: 'started' }, updatedAt: '2026-10-27T10:00:00Z' });
  const dated = withDesc('RECHECK-AFTER: 2026-11-05', { priority: 2, state: { name: 'Paused', type: 'backlog' } });
  const low = card({ priority: 4 });
  const r = bc.categorizeBoard([low, dated, worked, stuck], { now: NOW });
  assert.deepEqual(r.importantStuck.map((c) => c.title), ['Prod is down']);
});

test('flowFromInflow reads board-numbers counts and the self-tracking split', () => {
  const f = bc.flowFromInflow({ created: 10, completed: 7, canceled: 2, excluded: { created: { sessionTracking: 3 }, completed: { sessionTracking: 4 } } });
  assert.deepEqual(f, { created: 10, createdSelf: 3, done: 7, doneSelf: 4, canceled: 2, truncated: false });
  assert.equal(bc.flowFromInflow(null), null);
  assert.match(bc.flowLine(f), /10 cards added \(plus 3 that sessions filed/);
  assert.equal(bc.flowLine(null), 'Last 24 hours: not available.');
});

test('compareReports gives per-category deltas and handles a missing previous', () => {
  const a = bc.categorizeBoard([FIXTURES.ready()], { now: NOW });
  const b = bc.categorizeBoard([FIXTURES.ready(), FIXTURES.paused()], { now: NOW });
  const cmp = bc.compareReports(bc.snapshotOf(a), b);
  assert.equal(cmp.open.before, 1);
  assert.equal(cmp.open.after, 2);
  assert.equal(cmp.rows.find((r) => r.key === 'paused').delta, 1);
  assert.equal(cmp.rows.find((r) => r.key === 'ready').delta, 0);
  const none = bc.compareReports(null, b);
  assert.equal(none.rows[0].delta, null);
  assert.match(bc.formatCompareMarkdown(cmp), /\| Paused \| 0 \| 1 \| \+1 \|/);
});

test('snapshotOf carries counts only, never titles or ids', () => {
  const snap = bc.snapshotOf(bc.categorizeBoard([card({ title: 'Secret title' })], { now: NOW }));
  const text = JSON.stringify(snap);
  assert.doesNotMatch(text, /Secret title|BRO-\d/);
});

test('formatMarkdown: plain table with every row, totals, no card ids', () => {
  const board = Object.values(FIXTURES).map((f) => f());
  board.push(card({ priority: 1, title: 'Prod is down' }));
  const md = bc.formatMarkdown(bc.categorizeBoard(board, { now: NOW, lastRecheckStatusById: STATUS }), { flow: null });
  for (const c of bc.CATEGORIES) assert.ok(md.includes(`| ${c.label} |`), c.label);
  assert.ok(md.includes(`| **Total** | **${board.length}** |`));
  assert.match(md, /- Urgent: Prod is down \(Ready, a worker will pick it up\)/);
  assert.doesNotMatch(md, /BRO-\d/);
  assert.match(md, /recognised from the card text only/);
});

test('fetchOpenBoard pages through and refuses a partial board', async () => {
  let calls = 0;
  const two = async () => ({ issues: { nodes: [card()], pageInfo: { hasNextPage: ++calls < 2, endCursor: 'c' } } });
  assert.equal((await bc.fetchOpenBoard({ graphql: two })).length, 2);
  const endless = async () => ({ issues: { nodes: [card()], pageInfo: { hasNextPage: true, endCursor: 'c' } } });
  await assert.rejects(bc.fetchOpenBoard({ graphql: endless, maxPages: 3 }), /refusing to report a partial board/);
});

test('Other overlap counts only the cards that land in Other', () => {
  const r = bc.categorizeBoard([card(), card({ priority: 0 })], { now: NOW });
  const other = r.categories.find((c) => c.key === 'other');
  assert.equal(other.exclusive, 1);
  assert.equal(other.overlap, 1);
});

test('important and stuck: an Urgent In Review card still counts as stuck; In Progress does not', () => {
  const review = card({ priority: 1, title: 'Idle review', state: { name: 'In Review', type: 'started' } });
  const working = card({ priority: 1, title: 'Being fixed', state: { name: 'In Progress', type: 'started' }, updatedAt: '2026-10-27T10:00:00Z' });
  const r = bc.categorizeBoard([review, working], { now: NOW });
  assert.equal(r.cards[1].category, 'being-worked');
  assert.deepEqual(r.importantStuck.map((c) => c.title), ['Idle review']);
});

test('real block: "key" means a credential, not a "key decision"', () => {
  assert.equal(categoryOf(withDesc('PARKED: key decision pending from owner')), 'parked-owner-wording');
  assert.equal(categoryOf(withDesc('PARKED: needs the vendor key')), 'parked-real-block');
});

test('real block: "spend" means money, not "spending a worker session" (BRO-8915)', () => {
  assert.notEqual(categoryOf(withDesc('PARKED: Low-frequency Sentry error (1-2 events, 1 user): wait for it to recur before spending a worker session')), 'parked-real-block');
  assert.equal(categoryOf(withDesc('PARKED: needs owner approval to spend $40 on Bright Data')), 'parked-real-block');
  assert.equal(categoryOf(withDesc('PARKED: spend cap reached for this month')), 'parked-real-block');
  assert.equal(categoryOf(withDesc('PARKED: spending runs on the paid scraper needs approval')), 'parked-real-block');
});

test('the Other fixture lands there for its own reason, not a categorize error', () => {
  const r = bc.categorizeBoard([FIXTURES.other()], { now: NOW });
  assert.equal(r.cards[0].reason, 'no-priority');
});

test('a card that could not be read is named in the markdown', () => {
  const bad = card();
  Object.defineProperty(bad, 'description', { get() { throw new Error('boom'); } });
  assert.match(bc.formatMarkdown(bc.categorizeBoard([bad], { now: NOW })), /1 card could not be read/);
});

test('an open question becomes not-waiting once the answer path rewrites it', () => {
  const q = 'Ship the new homepage or keep the old one?';
  assert.equal(categoryOf(withDesc(full(q))), 'waiting-owner');
  assert.notEqual(categoryOf(withDesc(`ANSWERED by the owner: ${q} -> ship it`)), 'waiting-owner');
});

test('a card the dispatcher holds for the owner with no question gets its own row, not Other', () => {
  const c = withDesc('Owner must decide whether to keep this.\n\nVERIFY: node --test tests/unit/x.test.mjs');
  assert.equal(categoryOf(c), 'owner-gated-no-question');
  const r = bc.categorizeBoard([c], { now: NOW });
  assert.equal(bc.ownerGatedNoQuestion(r), 1);
  assert.match(bc.formatMarkdown(r), /Held for you, but no question written/);
  // Writing the real question moves it to Waiting on your answer.
  assert.equal(categoryOf(withDesc(`${full('Keep this or drop it?')}\n\nOwner must decide.`)), 'waiting-owner');
});

test('owner-gated cards without a question are named under the table', () => {
  const r = { cards: [{ category: 'other', reason: 'awaiting-owner' }, { category: 'other', reason: 'ios-app-repo' }, { category: 'ready', reason: 'awaiting-owner' }] };
  assert.equal(bc.ownerGatedNoQuestion(r), 1);
  assert.equal(bc.ownerGatedNoQuestion({}), 0);
});

test('board-report parseArgs', () => {
  assert.deepEqual(bc.parseReportArgs([]), { mode: 'markdown', compare: null, save: null });
  assert.equal(bc.parseReportArgs(['--json']).mode, 'json');
  assert.deepEqual(bc.parseReportArgs(['--compare=a.json']), { mode: 'compare', compare: 'a.json', save: null });
  assert.equal(bc.parseReportArgs(['--save=x.json']).save, 'x.json');
  assert.ok(bc.parseReportArgs(['--bogus']).error);
  assert.ok(bc.parseReportArgs(['--compare=']).error);
  assert.ok(bc.parseReportArgs(['--save=']).error, 'empty --save is refused');
  assert.ok(bc.parseReportArgs(['--compare=a.json', '--json']).error, 'two modes are refused');
});

test('an old RECHECK stamp on a Todo card is history: an Urgent one still shows as stuck', () => {
  const issue = withDesc('RECHECK-AFTER: 2026-10-01', { priority: 1 });
  const r = bc.categorizeBoard([issue], { now: NOW });
  assert.ok(!r.cards[0].traits.includes('dated-past'));
  assert.equal(r.importantStuck.length, 1);
});

test('prose date waits: a stamp moves the card out of parked-prose-wait, a real block stays a real block (BRO-6857)', () => {
  for (const reason of ['promote no earlier than 2026-11-13', 'needs about a week of per-lane data', 'waits for 2 weeks of hit data']) {
    assert.equal(categoryOf(withDesc(`PARKED: ${reason}`)), 'parked-prose-wait', reason);
  }
  const stamped = withDesc('PARKED: promote no earlier than 2026-11-13\nRECHECK-AFTER: 2026-11-13', { state: { name: 'Paused', type: 'backlog' } });
  assert.equal(categoryOf(stamped), 'dated-future');
  assert.equal(categoryOf(withDesc('PARKED: needs an API key from the vendor')), 'parked-real-block');
  assert.equal(categoryOf(withDesc('PARKED: waiting for upstream fix')), 'parked-other');
});

test('a card Codex rejected twice is ready for the Claude worker, not "Codex rejected it" (BRO-6857)', () => {
  const b = (at) => ({ body: '<!-- codex-runner-bounced -->\nCodex could not finish this.', createdAt: at });
  const two = card({ comments: { nodes: [b('2026-09-20T00:00:00Z'), b('2026-10-20T00:00:00Z')] } });
  assert.equal(categoryOf(two), 'ready');
  const one = card({ comments: { nodes: [b('2026-10-26T00:00:00Z')] } });
  assert.equal(categoryOf(one), 'codex-bounced');
});

test('started with no update for 2+ days is its own row and counts as stuck when Urgent', () => {
  const idle = card({ priority: 1, title: 'Idle claim', state: { name: 'In Progress', type: 'started' }, updatedAt: '2026-10-24T00:00:00Z' });
  const r = bc.categorizeBoard([idle], { now: NOW });
  assert.equal(r.cards[0].category, 'started-idle');
  assert.deepEqual(r.importantStuck.map((c) => c.title), ['Idle claim']);
});

test('a recent comment keeps a started card in Being worked; a full comment page cannot prove idle', () => {
  const base = { state: { name: 'In Progress', type: 'started' }, updatedAt: '2026-10-24T00:00:00Z' };
  const commented = card({ ...base, comments: { nodes: [{ body: 'working', createdAt: '2026-10-27T09:00:00Z' }] } });
  assert.equal(categoryOf(commented), 'being-worked');
  const full = card({ ...base, comments: { nodes: Array.from({ length: 100 }, () => ({ body: 'x', createdAt: '2026-10-20T00:00:00Z' })) } });
  assert.equal(categoryOf(full), 'being-worked');
});

test('digest tile: waiting falls back to the board table count, n/a only when the table is missing', () => {
  const { boardWaitingFallback } = require('../send-morning-digest.js');
  const r = bc.categorizeBoard([withDesc(full('Ship the new homepage or keep the old one?'))], { now: NOW });
  assert.equal(boardWaitingFallback(r), 1);
  assert.equal(boardWaitingFallback(r, 3), 3);
  assert.equal(boardWaitingFallback(null), null);
  assert.equal(boardWaitingFallback(undefined), null);
});

// ── BRO-6852: owner-hold sweep (real functions, no copies) ───────────────
const sweep = require('./owner-hold-sweep.js');
const hdisp = require('./headless-dispatchability.js');

const heldCard = (parked, over = {}) => card({ state: { name: 'Backlog', type: 'backlog' }, description: `PARKED: ${parked}\n\n${VERIFY}`, ...over });
const withComment = (issue, body) => ({ ...issue, comments: { nodes: [...issue.comments.nodes, { body, createdAt: '2026-10-30T00:00:00Z' }] } });

test('sweep selects only the two hold rows', () => {
  const held = heldCard('needs owner judgment on the wording');
  const machine = heldCard('alert-router parked', { description: `PARKED: BSC Daily alert\n\n${VERIFY}\nFiled by: autofix` });
  const asked = withDesc(full('Which colour should the header use?'));
  const plain = card();
  const ids = sweep.selectHolds([held, machine, asked, plain], { now: NOW }).map((h) => h.issue.identifier);
  assert.ok(ids.includes(held.identifier));
  for (const other of [asked, plain]) assert.ok(!ids.includes(other.identifier));
  // every selected card really is in one of the two board rows
  for (const h of sweep.selectHolds([held, machine, asked, plain], { now: NOW })) {
    assert.ok(['parked-owner-wording', 'owner-gated-no-question'].includes(categoryOf(h.issue)));
  }
});

test('sweep releases worker work and the released card is picker-ready', () => {
  const c = heldCard('needs owner judgment on the wording');
  assert.equal(categoryOf(c), 'parked-owner-wording');
  const r = sweep.classifyHold(c, { now: NOW });
  assert.equal(r.action, 'release');
  const view = sweep.releasedView(c, NOW);
  assert.ok(bc.cardTraits(view, { nowMs: NOW.getTime() }).traits.has('ready'));
  assert.equal(view.state.name, 'Todo');
  assert.ok(!/^\s*PARKED:/im.test(view.description));
});

test('the release comment clears the owner gate and is not re-gated by its own words', () => {
  assert.equal(hdisp.commentClearsOwnerGate([sweep.releaseComment(NOW)], 'plain description'), true);
});

test('sweep sends owner-only needs to a question and keeps real blocks and risky actions parked', () => {
  assert.equal(sweep.classifyHold(heldCard('owner has to log in and renew the cookie'), { now: NOW }).action, 'owner-question');
  assert.equal(sweep.classifyHold(heldCard('needs the Resend API key from owner'), { now: NOW }).action, 'leave');
  assert.equal(sweep.classifyHold(heldCard('owner go-ahead before we send the email broadcast'), { now: NOW }).action, 'leave');
});

test('a card released by the sweep and held again goes to an owner question, not another release', () => {
  const again = withComment(heldCard('needs owner judgment on the wording'), sweep.releaseComment(NOW));
  assert.equal(sweep.classifyHold(again, { now: NOW }).action, 'owner-question');
  assert.equal(sweep.classifyHold(again, { now: NOW }).why, 're-held-after-release');
});

test('an owner answer ends the wait named in the park line', () => {
  const answered = card({ state: { name: 'Todo', type: 'unstarted' }, description: `PARKED: waits on owner colour choice\nANSWERED by the owner (see the "Owner decision" comment on this card).\n${VERIFY}` });
  assert.equal(sweep.classifyHold(answered, { now: NOW }).action, 'release');
});

test('a card with no safe VERIFY is left, not released into a loop', () => {
  const noVerify = heldCard('needs owner judgment on the wording', { description: 'PARKED: needs owner judgment on the wording\n\nNo check here.' });
  assert.equal(sweep.classifyHold(noVerify, { now: NOW }).action, 'leave');
});

test('planSweep caps releases and questions, and only accepts real DECISION NEEDED blocks', () => {
  const cards = [1, 2, 3].map(() => heldCard('needs owner judgment on the wording'));
  const plan = sweep.planSweep(cards, { now: NOW, releaseCap: 2 });
  assert.equal(plan.releases.length, 2);
  assert.equal(plan.deferred.length, 1);
  const login = heldCard('owner has to log in and renew the cookie');
  assert.equal(sweep.planSweep([login], { now: NOW }).needsQuestion.length, 1);
  const bad = sweep.planSweep([login], { now: NOW, questions: { [login.identifier]: 'please decide' } });
  assert.equal(bad.questions.length, 0);
  assert.equal(bad.needsQuestion.length, 1);
  const q = 'DECISION NEEDED: Renew the cookie?\nWhy this is your call: only you have the login.\nOwner step 1: Log in.';
  const ok = sweep.planSweep([login], { now: NOW, questions: { [login.identifier]: q } });
  assert.equal(ok.questions.length, 1);
  // the written block really lands the card in "Waiting on you"
  const written = { ...login, description: sweep.withQuestion(login.description, q) };
  assert.equal(categoryOf(written), 'waiting-owner');
  const cap = sweep.planSweep([login, heldCard('owner has to log in again')], { now: NOW, questionCap: 1,
    questions: { [login.identifier]: q } });
  assert.equal(cap.questions.length, 1);
});

test('a park that waits on an event is left, not released', () => {
  const r = sweep.classifyHold(heldCard('needs a real recorded night to curate the file; blocked until the first import has run'), { now: NOW });
  assert.equal(r.action, 'leave');
});

test('taste, money and naming holds are asked about, never released (park line or notes only)', () => {
  const V = '\n## Acceptance criteria\nVERIFY: node --test scripts/lib/foo.test.mjs';
  const card = (d) => ({ identifier: 'BRO-1', title: 't', priority: 3, state: { name: 'Backlog', type: 'backlog' }, labels: { nodes: [] }, comments: { nodes: [] }, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', description: d + V });
  for (const d of ['PARKED: owner decision on the homepage color scheme', 'PARKED: owner sign-off on which pricing tier to offer',
    'PARKED: awaiting owner: pick the new logo', 'PARKED: owner approval to buy the domain', 'owner-judgment\nDecide the homepage color scheme']) {
    assert.equal(sweep.classifyHold(card(d), { now: NOW }).action, 'owner-question', d);
  }
});

test('BRO-6853: a past-dated card is "failed" only when the ledger last said fail', () => {
  const mk = () => withDesc('RECHECK-AFTER: 2026-10-20', { state: { name: 'Paused', type: 'backlog' } });
  const a = mk(); const b = mk(); const c = mk();
  const st = new Map([[a.identifier, 'fail'], [b.identifier, 'pass']]);
  const r = bc.categorizeBoard([a, b, c], { now: NOW, lastRecheckStatusById: st });
  assert.deepEqual(r.cards.map((x) => x.category), ['dated-past-failed', 'dated-past', 'dated-past']);
  assert.equal(bc.categorizeBoard([a], { now: NOW }).cards[0].category, 'dated-past', 'no ledger: waiting, not failed');
});

test('BRO-6853: past-dated Urgent/High cards are not "important and stuck" in either dated row', () => {
  const a = withDesc('RECHECK-AFTER: 2026-10-20', { priority: 1, state: { name: 'Paused', type: 'backlog' } });
  const r = bc.categorizeBoard([a], { now: NOW, lastRecheckStatusById: new Map([[a.identifier, 'fail']]) });
  assert.equal(r.importantStuck.length, 0);
});

test('BRO-6853: lastRecheckStatuses keeps the newest real verdict, ignores skips and legacy ids', () => {
  const m = bc.lastRecheckStatuses([
    { event: 'recheck', cardId: 'BRO-1', status: 'fail' },
    { event: 'recheck', cardId: 'BRO-1', status: null, skip: 'claimed' },
    { event: 'recheck', cardId: 'BRO-2', status: 'fail' },
    { event: 'recheck', cardId: 'BRO-2', status: 'pass' },
    { event: 'recheck', cardId: '3b1637c5-416f-81db-b58e-c217c1fea6f0', status: 'fail' },
    { event: 'recheck-summary', cardId: 'BRO-3', status: 'fail' },
  ]);
  assert.deepEqual([...m], [['BRO-1', 'fail'], ['BRO-2', 'pass']]);
  const late = bc.lastRecheckStatuses([
    { event: 'recheck', cardId: 'BRO-9', status: 'fail', ts: '2026-11-02T00:00:00Z' },
    { event: 'recheck', cardId: 'BRO-9', status: 'pass', ts: '2026-10-01T00:00:00Z' },
  ]);
  assert.equal(late.get('BRO-9'), 'fail', 'file order does not beat the timestamp');
});

test('BRO-6853: the board report prints the failed and waiting rows separately', () => {
  const a = withDesc('RECHECK-AFTER: 2026-10-20', { state: { name: 'Paused', type: 'backlog' } });
  const md = bc.formatMarkdown(bc.categorizeBoard([a], { now: NOW, lastRecheckStatusById: new Map([[a.identifier, 'fail']]) }));
  assert.match(md, /Date passed, its check failed \| 1 \|/);
  assert.match(md, /Date passed, waiting for its check \| 0 \|/);
  assert.doesNotMatch(md, /check still failing/);
});

test('BRO-6852: alert-router filing boilerplate ("Mac-side pass") is not read as an owner-only need', () => {
  const d = 'Filed by owner-alert-router for dispatch-at-filing (BRO-4054). The Mac-side red-first pass dispatches it headless within 5 minutes; it needs no owner triage unless the VERIFY line says owner-judgment.\nVERIFY: owner-judgment\n';
  const r = sweep.classifyHold(withDesc(d), { now: NOW });
  assert.notEqual(r.action, 'owner-question', r.why);
});

// ── BRO-6870: the email table groups rows under four plain headings ──────
test('groups: every category is in exactly one group, so subtotals add to the open count', () => {
  const keys = bc.GROUPS.flatMap((g) => g.keys);
  assert.equal(new Set(keys).size, keys.length, 'a category is in two groups');
  assert.deepEqual([...keys].sort(), bc.CATEGORIES.map((c) => c.key).sort());
  const r = bc.categorizeBoard(Object.values(FIXTURES).map((f) => f()), { now: NOW, lastRecheckStatusById: STATUS });
  const groups = bc.groupBoard(r);
  assert.equal(groups.length, 4);
  assert.equal(groups.reduce((a, g) => a + g.exclusive, 0), r.open);
  assert.equal(groups.reduce((a, g) => a + g.rows.length, 0), bc.CATEGORIES.length);
});

test('groups: a category with no group goes to a last group instead of vanishing or blanking the table', () => {
  const r = bc.categorizeBoard([], { now: NOW });
  r.categories.push({ key: 'brand-new', label: 'x', exclusive: 2, overlap: 2, byPriority: { urgent: 1, high: 0 } });
  const groups = bc.groupBoard(r);
  assert.equal(groups.length, 5);
  assert.equal(groups[4].exclusive, 2);
  assert.equal(groups.reduce((a, g) => a + g.exclusive, 0), 2);
});

test('labels use plain words: no VERIFY, repo, cloud workers or Codex', () => {
  for (const c of bc.CATEGORIES) assert.doesNotMatch(c.label, /VERIFY|repo\b|cloud worker|Codex/i, c.label);
  for (const g of bc.GROUPS) assert.doesNotMatch(`${g.title} ${g.blurb}`, /VERIFY|repo\b|cloud worker|Codex/i, g.key);
});

test('BRO-7689: a past-date card the recheck skips is not "Date passed, waiting for its check"', () => {
  const { pastDateHold } = require('./recheck-past-date.js');
  const { mapIssueToCard } = require('./linear-recheck-source.js');
  const { RECHECK_HANDOFF_MARKER } = require('./autonomous-recheck-core.js');
  const paused = { state: { name: 'Paused', type: 'backlog' } };
  const stampComment = { body: 'RECHECK-AFTER: 2026-10-20', createdAt: '2026-10-19T00:00:00Z' };
  const handoff = (at) => ({ body: `${RECHECK_HANDOFF_MARKER} the test failed`, createdAt: at });
  const owed = card({ ...paused, comments: { nodes: [stampComment] } });
  const parked = withDesc('PARKED: needs the owner\'s Apple ID password', { ...paused, comments: { nodes: [stampComment] } });
  const handedRecent = card({ ...paused, comments: { nodes: [stampComment, handoff('2026-10-25T00:00:00Z')] } });
  const handedStale = card({ ...paused, comments: { nodes: [stampComment, handoff('2026-10-10T00:00:00Z')] } });
  const restamped = card({ ...paused, comments: { nodes: [handoff('2026-10-18T00:00:00Z'), stampComment] } });
  const cats = Object.fromEntries([['owed', owed], ['parked', parked], ['handedRecent', handedRecent], ['handedStale', handedStale], ['restamped', restamped]]
    .map(([k, c]) => [k, categoryOf(c)]));
  assert.equal(cats.owed, 'dated-past');
  assert.notEqual(cats.parked, 'dated-past');
  assert.notEqual(cats.handedRecent, 'dated-past');
  assert.equal(cats.handedStale, 'dated-past', 'a hand-off older than the grace window is owed again');
  assert.equal(cats.restamped, 'dated-past', 'a hand-off before the newest stamp does not count');
  // The table and the digest read the same rule: "waiting for its check" <=> pastDateHold is null.
  for (const c of [owed, parked, handedRecent, handedStale, restamped]) {
    assert.equal(categoryOf(c) === 'dated-past', pastDateHold(mapIssueToCard(c), NOW.getTime()) === null, c.identifier);
  }
});

test('BRO-7689: a held card whose check failed still shows as failed; an owner-worded past-date hold reaches owner-hold-sweep', () => {
  const sweep = require('./owner-hold-sweep.js');
  const paused = { state: { name: 'Paused', type: 'backlog' } };
  const stampComment = { body: 'RECHECK-AFTER: 2026-10-20', createdAt: '2026-10-19T00:00:00Z' };
  const failedHeld = withDesc('PARKED: needs the owner\'s Apple ID password', { ...paused, comments: { nodes: [stampComment] } });
  STATUS.set(failedHeld.identifier, 'fail');
  assert.equal(categoryOf(failedHeld), 'dated-past-failed');
  const ownerWorded = withDesc('PARKED: waiting on the owner go-ahead', { ...paused, comments: { nodes: [stampComment] } });
  assert.equal(categoryOf(ownerWorded), 'parked-owner-wording');
  assert.deepEqual(sweep.selectHolds([ownerWorded], { now: NOW }).map((h) => h.row), ['parked-owner-wording']);
});

// BRO-9560: a RECHECK-AFTER date that falls before the class's quiet window after the fix is waiting, not overdue.
// The nightly recheck passes such a card but keeps it open on purpose (checkClassFixTooRecent), so the board must agree.
test('BRO-9560: past stamp inside the class quiet window is dated-future, outside it dated-past', () => {
  const det = 'VERIFY: node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-nytg';
  const mk = (stampCommentAt) => withDesc(`RECHECK-AFTER: 2026-10-20\n${det}`, {
    state: { name: 'Paused', type: 'backlog' },
    comments: { nodes: [{ body: 'RECHECK-AFTER: 2026-10-20', createdAt: stampCommentAt, user: { name: 'bot' } }] },
  });
  const held = mk('2026-10-10T00:00:00Z');
  assert.equal(categoryOf(held), 'dated-past', 'no recheck pass on record: stays overdue');
  STATUS.set(held.identifier, 'pass');
  assert.equal(categoryOf(held), 'dated-future', 'passed, fix 17 days old, class needs 28');
  const old = mk('2026-09-01T00:00:00Z'); STATUS.set(old.identifier, 'pass');
  assert.equal(categoryOf(old), 'dated-past', 'quiet window over: genuinely overdue');
  const plain = withDesc('RECHECK-AFTER: 2026-10-20', { state: { name: 'Paused', type: 'backlog' } });
  assert.equal(categoryOf(plain), 'dated-past', 'no detector check: unchanged');
  assert.equal(bc.quietWindowHold(plain, NOW.getTime()), false);
});

test('BRO-9560: a backticked detector command still holds, and a recorded failure stays dated-past-failed', () => {
  const mk = (desc) => card({ description: desc, state: { name: 'Paused', type: 'backlog' }, comments: { nodes: [{ body: 'RECHECK-AFTER: 2026-10-20', createdAt: '2026-10-10T00:00:00Z', user: { name: 'bot' } }] } });
  const cmd = 'node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-nytg';
  const tick = mk('RECHECK-AFTER: 2026-10-20\nVERIFY: `' + cmd + '`'); STATUS.set(tick.identifier, 'pass');
  assert.equal(categoryOf(tick), 'dated-future');
  const retr = mk('RECHECK-AFTER: 2026-10-20\nVERIFY: retracted\n' + cmd); STATUS.set(retr.identifier, 'pass');
  assert.equal(categoryOf(retr), 'dated-past', 'retracted check holds nothing');
  const failed = mk('RECHECK-AFTER: 2026-10-20\nVERIFY: ' + cmd);
  STATUS.set(failed.identifier, 'fail');
  assert.equal(categoryOf(failed), 'dated-past-failed');
});

test('BRO-9560: the digest line does not count a quiet-window card as already past its date', () => {
  const hs = require('./board-health-summary.js');
  const c = card({ description: `${VERIFY}\nRECHECK-AFTER: 2026-10-20\nVERIFY: node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-nytg`, state: { name: 'Paused', type: 'backlog' }, comments: { nodes: [{ body: 'RECHECK-AFTER: 2026-10-20', createdAt: '2026-10-10T00:00:00Z', user: { name: 'bot' } }] } });
  const run = () => hs.summarizeBoardHealth({ report: bc.categorizeBoard([c], { now: NOW, lastRecheckStatusById: STATUS }), now: NOW });
  assert.equal(run().datePassed, 1, 'no pass on record: counted overdue');
  STATUS.set(c.identifier, 'pass');
  assert.equal(run().datePassed, 0, 'held by the quiet window: not overdue');
});

test('BRO-9560: the digest headline counter also treats a passed quiet-window card as waiting', () => {
  const bs = require('./board-summary.js');
  const c = card({ description: `${VERIFY}\nRECHECK-AFTER: 2026-10-20\nVERIFY: node scripts/recurrence-detector.js --check-class text-missed-at-first-pass-nytg`, state: { name: 'Paused', type: 'backlog' }, comments: { nodes: [{ body: 'RECHECK-AFTER: 2026-10-20', createdAt: '2026-10-10T00:00:00Z', user: { name: 'bot' } }] } });
  assert.equal(bs.summarizeAwaitingCheck([c], { now: NOW }).overdue, 1);
  assert.equal(bs.summarizeAwaitingCheck([c], { now: NOW, lastRecheckStatusById: new Map([[c.identifier, 'pass']]) }).overdue, 0);
});

// BRO-10062: the digest said "6 failed the test on its date" while some had only been checked too early
// and others had been re-fixed since the run that failed them.
const DAY_1 = '2026-11-01T09:00:00Z';
const paused = (comments) => card({ state: { name: 'Paused', type: 'backlog' }, comments: { nodes: comments } });
const fail = { event: 'recheck', cardId: 'BRO-1', status: 'fail', sha: 'x', ts: '2026-11-04T09:00:00Z' };
const rowsFor = (issue, entries) => {
  const s = bc.lastRecheckStatuses(entries, Date.parse('2026-11-05T12:00:00Z'));
  const r = bc.categorizeBoard([issue], { now: new Date('2026-11-05T12:00:00Z'), lastRecheckStatusById: s });
  const n = (k) => r.categories.find((c) => c.key === k).overlap;
  return { failed: n('dated-past-failed'), past: n('dated-past'), future: n('dated-future') };
};

test('BRO-10062: a failed check on a passed date still counts as failed', () => {
  const issue = paused([{ createdAt: DAY_1, body: 'RECHECK-AFTER: 2026-11-03' }]);
  issue.identifier = 'BRO-1';
  assert.deepEqual(rowsFor(issue, [fail]), { failed: 1, past: 0, future: 0 });
});

test('BRO-10062: a fail the nightly held as too early is waiting, not failed', () => {
  const issue = paused([{ createdAt: DAY_1, body: 'RECHECK-AFTER: 2026-11-03' }]);
  issue.identifier = 'BRO-1';
  const held = { event: 'recheck-handoff-held', cardId: 'BRO-1', ts: '2026-11-04T09:00:01Z' };
  assert.deepEqual(rowsFor(issue, [fail, held]), { failed: 0, past: 0, future: 1 });
});

test('BRO-10062: a fail older than the card\'s newest RECHECK-AFTER comment is not counted', () => {
  const issue = paused([
    { createdAt: DAY_1, body: 'RECHECK-AFTER: 2026-11-03' },
    { createdAt: '2026-11-04T15:00:00Z', body: 'fixed again. RECHECK-AFTER: 2026-11-04' },
  ]);
  issue.identifier = 'BRO-1';
  assert.deepEqual(rowsFor(issue, [fail]), { failed: 0, past: 1, future: 0 });
});

test('BRO-10062: the hold lasts past 30h, ends when a newer run fails without one, and reads "due" once the window opens', () => {
  const f = { ...fail, earliestPass: { at: '2026-11-20T00:00:00Z' } };
  const held = { event: 'recheck-handoff-held', cardId: 'BRO-1', ts: '2026-11-04T09:00:01Z' };
  const at = (entries, now) => bc.lastRecheckStatuses(entries, Date.parse(now)).get('BRO-1');
  assert.equal(at([f, held], '2026-11-09T12:00:00Z'), 'held');
  assert.equal(at([f, held], '2026-11-21T12:00:00Z'), 'due');
  assert.equal(at([f, held, { ...f, ts: '2026-11-05T09:00:00Z' }], '2026-11-05T12:00:00Z'), 'fail');
});

test('BRO-10062: a later comment quoting the failed date does not hide the failure', () => {
  const issue = paused([
    { createdAt: DAY_1, body: 'RECHECK-AFTER: 2026-11-03' },
    { createdAt: '2026-11-04T15:00:00Z', body: 'still broken, the RECHECK-AFTER: 2026-11-03 check failed' },
  ]);
  issue.identifier = 'BRO-1';
  assert.deepEqual(rowsFor(issue, [fail]), { failed: 1, past: 0, future: 0 });
});

test('BRO-10062: quoting the date on the day it failed does not hide it, and the headline honours a hold older than 30h', () => {
  const issue = paused([
    { createdAt: DAY_1, body: 'RECHECK-AFTER: 2026-11-04' },
    { createdAt: '2026-11-04T15:00:00Z', body: 'still broken, the RECHECK-AFTER: 2026-11-04 check failed' },
  ]);
  issue.identifier = 'BRO-1';
  assert.deepEqual(rowsFor(issue, [fail]), { failed: 1, past: 0, future: 0 });
  const { summarizeAwaitingCheck } = require('./board-summary.js');
  const out = summarizeAwaitingCheck([issue], { now: new Date('2026-11-09T12:00:00Z'), lastRecheckStatusById: new Map([['BRO-1', 'held']]) });
  assert.deepEqual([out.waiting, out.overdue], [1, 0]);
});
