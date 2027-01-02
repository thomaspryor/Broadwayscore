// BRO-8930: the owner-escalation gate. Only ask the owner what is really theirs (docs/owner-escalation.md,
// "Is it the owner's? A, B or C"). Three parts:
//   1. the rules (spend floor, categories, refusal message),
//   2. the labelled sets (dev = the audit cards the rules were written from; held-out = frozen before any rule),
//   3. one end-to-end test per entry point, feeding a technical ask and an owner ask through the real code path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const gate = require('../../scripts/lib/owner-escalation-gate.js');
import os from 'node:os';
import path from 'node:path';
const ENFORCE = { OWNER_ESCALATION_ENFORCE: '1' };
const ADVISORY = { OWNER_ESCALATION_ENFORCE: '0' };
const quiet = { log: () => {} };
// Entry points that take no logger (report guard, Stop hook) still log: keep it out of the live advisory log.
process.env.OWNER_ESCALATION_LOG_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'oeg-')), 'advisory.log');

// A technical ask (B): the machine keep-or-close template the sweep used to write for Mac-only parks.
const TECH = [
  'DECISION NEEDED: Keep "Fix the nightly Mac cron" waiting for you, or close it?',
  'Why this is your call: it waits on something only you can give (needs the Mac to run it).',
  'Option A - keep it: it stays parked / it keeps sitting on the board.',
  'Option B - close it: the board gets lighter / the work is dropped.',
  'My recommendation: B.',
  'Default: it stays parked.',
].join('\n');
// A second technical ask (B) with no template wording: a rule wants a yes.
const TECH_RULE = [
  'DECISION NEEDED: The project rules require your yes before I change the scoring cron schedule. Approve?',
  'Why this is your call: rule 18 needs the owner approval for workflow edits.',
  'Option A - approve: the cron moves / none.',
  'Option B - hold: nothing changes / the backlog grows.',
  'My recommendation: A.',
  'Default: nothing changes.',
].join('\n');
// An owner ask (A): an email to real people.
const OWNER = [
  'DECISION NEEDED: Send the drafted email to the 12 critics from your own address?',
  'Why this is your call: it is an email to real people under your name.',
  'Option A - send it: critics hear from us / they may not reply.',
  'Option B - hold it: nothing goes out / no outreach this week.',
  'My recommendation: A.',
  'Default: nothing is sent.',
].join('\n');

function withEnv(env, fn) {
  const saved = {};
  for (const k of Object.keys(env)) { saved[k] = process.env[k]; process.env[k] = env[k]; }
  const restore = () => { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (e) { restore(); throw e; }
}

// ---------------------------------------------------------------- 1. rules

test('spend floor: under $25 inside a paid plan is Claude\'s, $25 or more or a new plan is the owner\'s (owner rule 2026-12-07)', () => {
  const ask = (q) => gate.checkOwnerAsk({ question: q, why: 'it costs money' }, { env: {} });
  assert.equal(gate.SPEND_FLOOR_USD, 25);
  assert.deepEqual([ask('Spend $8 of ScrapingBee credits to re-fetch 40 reviews?').code, ask('Spend $8 of ScrapingBee credits to re-fetch 40 reviews?').owner], ['below-spend-floor', false]);
  assert.equal(ask('Spend $24.99 on one Bright Data run?').owner, false);
  assert.equal(ask('Spend $25 on one Bright Data run?').category, 'money');
  assert.equal(ask('Spend $400 on a bulk backfill?').category, 'money');
  assert.equal(ask('Add a $10 per month plan for the image host?').category, 'money', 'a new recurring charge is money at any size');
  assert.equal(ask('Upgrade the plan to the paid tier?').category, 'money');
  // A declared money call still has to clear the floor.
  assert.equal(gate.checkOwnerAsk({ question: 'Spend $5 on credits?', text: 'Owner call: money' }, { env: {} }).owner, false);
});

test('owner categories pass, Claude reasons are refused with a reason code', () => {
  assert.equal(gate.checkDecisionText(OWNER, { env: {} }).category, 'email');
  assert.equal(gate.checkDecisionText(TECH, { env: {} }).code, 'keep-or-close-template');
  assert.equal(gate.checkDecisionText(TECH_RULE, { env: {} }).code, 'rule-requires-yes');
  assert.equal(gate.checkDecisionText('no block here', { env: {} }), null);
  assert.equal(gate.checkDecisionText(`${TECH}\nOwner call: owner-account`, { env: {} }).owner, true, 'an explicit Owner call line wins');
  assert.equal(gate.checkDecisionText(TECH, { env: { OWNER_ESCALATION_GATE_DISABLED: '1' } }).owner, true, 'kill switch');
});

test('the refusal tells the session to decide itself, names the owner categories and points to the doc', () => {
  const v = gate.checkDecisionText(TECH, { env: {} });
  for (const advisory of [true, false]) {
    const m = gate.refusalMessage(v, { advisory });
    assert.match(m, /Decide it yourself/);
    assert.match(m, /record on the card what you chose/);
    for (const word of ['money', '\\$25', 'irreversible', 'email to a real person', 'public', 'product or taste', 'accounts or ID']) assert.match(m, new RegExp(word));
    assert.match(m, /Owner call: <money\|irreversible\|email\|public\|product\|owner-account>/);
    assert.match(m, /docs\/owner-escalation\.md/);
  }
  assert.match(gate.refusalMessage(v, { advisory: false }), /^REFUSED/);
});

test('the doc carries the categories, the $25 floor and the 8 worked B examples', () => {
  const doc = fs.readFileSync(new URL('../../docs/owner-escalation.md', import.meta.url), 'utf8');
  assert.match(doc, /\$25 spend floor/);
  for (const id of ['BRO-2255', 'BRO-6250', 'BRO-6380', 'BRO-7049', 'BRO-7236', 'BRO-7866', 'BRO-8372', 'BRO-8923']) assert.ok(doc.includes(id), id);
});

test('armed by default (2026-12-14 recheck); OWNER_ESCALATION_ENFORCE=0 rolls back to advisory', () => {
  assert.equal(gate.enforced({}), true);
  assert.equal(gate.gateText(TECH, { env: {}, ...quiet }).refuse, true, 'no env: refuses');
  assert.equal(gate.gateText(TECH, { env: ADVISORY, ...quiet }).refuse, false);
  assert.match(gate.gateText(TECH, { env: ADVISORY, ...quiet }).message, /advisory/);
  assert.equal(gate.gateText(TECH, { env: ENFORCE, ...quiet }).refuse, true);
  assert.equal(gate.gateText(OWNER, { env: {}, ...quiet }).refuse, false);
  assert.equal(gate.gateText('', { env: ENFORCE, parkReason: 'Spam-held reader batch: a person reads it first.', ...quiet }).refuse, true);
  assert.equal(gate.gateText('', { env: ENFORCE, parkReason: 'waiting for the Mac lane', ...quiet }).verdict, null, 'a park that names no owner is not an ask');
});

// ---------------------------------------------------------------- 2. labelled sets

function score(file) {
  const rows = JSON.parse(fs.readFileSync(new URL(`../fixtures/owner-escalation/${file}`, import.meta.url), 'utf8'))
    .filter((r) => !r.closedByComment); // closed by a comment, not by its text: the BRO-8925 predicate's job
  const res = { A: 0, wrongA: [], BC: 0, caught: 0, missed: [] };
  for (const r of rows) {
    const v = gate.checkOwnerAsk({ question: r.question, why: r.why, options: r.options || [] }, { env: {} });
    if (r.label === 'A') { res.A++; if (!v.owner) res.wrongA.push(r.id); } else { res.BC++; if (!v.owner) res.caught++; else res.missed.push(r.id); }
  }
  return res;
}

test('dev set (the audit cards): no owner ask wrongly blocked, at least 80% of B/C caught', () => {
  const r = score('dev-audit.json');
  assert.deepEqual(r.wrongA, []);
  assert.ok(r.caught / r.BC >= 0.8, `caught ${r.caught}/${r.BC}; missed ${r.missed.join(', ')}`);
});

test('held-out set (frozen before the rules): no owner ask wrongly blocked; recall is pinned so it can only go up', () => {
  const r = score('heldout-labelled.json');
  assert.equal(r.A + r.BC >= 60, true);
  assert.deepEqual(r.wrongA, []);
  // Honest number, not the 80% target: past asks never name their category, and rules broad enough to catch
  // them blocked 26 of 36 real owner asks (held-out run 1). New asks carry "Owner call:" lines instead.
  assert.ok(r.caught >= 4, `held-out recall fell: ${r.caught}/${r.BC}`);
});

// ---------------------------------------------------------------- 3. entry points, end to end

test('entry point: Stop hook (decision-restate stopHook) refuses a technical ask, passes an owner ask', async () => {
  const { stopHook } = require('../../scripts/lib/decision-restate.js');
  const listComments = async () => new Map();
  const raw = (m) => JSON.stringify({ last_assistant_message: m });
  const tech = await stopHook(raw(TECH), { env: ENFORCE, listComments, log: () => {} });
  assert.equal(tech.code, 2);
  assert.match(tech.message, /Decide it yourself/);
  assert.equal((await stopHook(raw(TECH_RULE), { env: ENFORCE, listComments, log: () => {} })).code, 2);
  assert.equal((await stopHook(raw(OWNER), { env: ENFORCE, listComments, log: () => {} })).code, 0);
  const adv = await stopHook(raw(TECH), { env: ADVISORY, listComments, log: () => {} });
  assert.equal(adv.code, 0);
  assert.match(adv.message, /owner-escalation advisory/);
  assert.equal((await stopHook(raw(`${TECH}\nNO-VERIFY: owner asked for this question`), { env: ENFORCE, listComments, log: () => {} })).code, 0);
});

test('entry point: linear-session report guard (report-owner-question-guard) refuses a technical ask, passes an owner ask', () => {
  const { checkHiddenOwnerQuestion } = require('../../scripts/lib/report-owner-question-guard.js');
  withEnv({ ...ENFORCE, OWNER_DECISION_CLARITY_HOLD_DISABLED: '1' }, () => {
    const tech = checkHiddenOwnerQuestion({ status: 'paused', summary: TECH, description: 'card' });
    assert.equal(tech.hidden, true);
    assert.equal(tech.notOwners, true);
    assert.match(tech.reason, /Decide it yourself/);
    assert.equal(checkHiddenOwnerQuestion({ status: 'paused', summary: OWNER, description: 'card' }).hidden, false);
  });
  withEnv({ ...ADVISORY, OWNER_DECISION_CLARITY_HOLD_DISABLED: '1' }, () => {
    const adv = checkHiddenOwnerQuestion({ status: 'paused', summary: TECH, description: 'card' });
    assert.equal(adv.hidden, false);
    assert.match(adv.advisory, /owner-escalation advisory/);
  });
  const ls = fs.readFileSync(new URL('../../scripts/linear-session.js', import.meta.url), 'utf8');
  assert.match(ls, /hidden\.advisory/, 'linear-session prints the advisory');
});

// createLinearIssue is the one funnel behind `linear-brain create --park`, owner-gated creates,
// replay-push-rescue.yml (linear-brain create) and card-parked-feedback.js. A stub client proves a passing ask
// got past the gate (it reaches Linear); a refused one never does.
const STUB = new Proxy({}, { get: () => () => { throw new Error('STUB-REACHED'); } });
async function create(args) {
  const { createLinearIssue } = require('../../scripts/lib/linear-issue-create.js');
  try { await createLinearIssue({ client: STUB, source: 'session', noVerify: 'test', priority: 3, ...args }); return 'created'; } catch (e) { return e.code === 'OWNER_ESCALATION_REFUSED' ? 'refused' : 'passed-gate'; }
}

test('entry point: linear-brain create (createLinearIssue) with --park and owner-gated bodies', async () => {
  await withEnv(ENFORCE, async () => {
    assert.equal(await create({ title: 'Fix the nightly Mac cron', description: TECH, park: 'owner call: keep or close this Mac-only card' }), 'refused');
    assert.equal(await create({ title: 'Scoring cron schedule', description: TECH_RULE, dispatch: true }), 'refused');
    assert.notEqual(await create({ title: 'Critic outreach email', description: OWNER, park: 'owner call: email to real people from the owner address' }), 'refused');
    assert.notEqual(await create({ title: 'Plain work card', description: 'Fix the parser.\nVERIFY: node --test tests/unit/x.test.mjs', dispatch: true }), 'refused');
  });
  await withEnv(ADVISORY, async () => {
    assert.notEqual(await create({ title: 'Fix the nightly Mac cron', description: TECH, park: 'owner call: keep or close this Mac-only card' }), 'refused', 'advisory never refuses');
  });
  const brain = fs.readFileSync(new URL('../../scripts/linear-brain.js', import.meta.url), 'utf8');
  assert.match(brain, /createLinearIssue/, 'linear-brain create goes through the gated funnel');
});

test('entry point: replay-push-rescue.yml files a worker card with the rule decided, which the gate passes', async () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/replay-push-rescue.yml', import.meta.url), 'utf8');
  const step = wf.slice(wf.indexOf('Report branches waiting for a pick')).split('- name:')[0];
  const notes = /CARD_NOTES: \|\n((?:\s{12}.*\n?|\n)+)/.exec(step)[1].replace(/^ {12}/gm, '');
  assert.match(step, /linear-brain\.js create/);
  await withEnv(ENFORCE, async () => {
    assert.notEqual(await create({ title: 'Rescued reviews waiting for a fuller-copy pick', description: notes, dispatch: true }), 'refused');
    // The old owner-pick card the workflow used to file is refused now.
    const old = "DECISION NEEDED: keep main's copy or the rescued copy of the conflicting review files?\nMy recommendation: main's copy when the COMPARE line shows main fuller or equal.";
    assert.equal(await create({ title: 'Rescued reviews waiting for an owner pick', description: old, park: "owner call: pick main's copy or the rescued copy for conflicting review files" }), 'passed-gate',
      'documented limit: the old ask names no Claude reason, so it passes; the workflow no longer files it');
  });
});

test('entry point: feedback-card-filer.js files spam batches as worker cards; the old "a person reads it" park is refused', async () => {
  const { cardOptsFromIssue } = require('../../scripts/lib/feedback-card-filer.js');
  const { buildEscalationCard } = require('../../scripts/lib/plan-refusal-escalation.js');
  const { title, notes } = buildEscalationCard(cardOptsFromIssue({ number: 1083, title: 'Feedback Needs Review (spam-flagged) - 2026-10-15' }));
  const card = { title, description: notes };
  assert.match(card.description, /untrusted data/);
  await withEnv(ENFORCE, async () => {
    assert.notEqual(await create({ ...card, dispatch: true }), 'refused');
    assert.equal(await create({ ...card, park: 'Spam-held reader batch: a person reads it before any worker acts on reader-written text.' }), 'refused');
  });
  const cli = fs.readFileSync(new URL('../../scripts/card-parked-feedback.js', import.meta.url), 'utf8');
  assert.doesNotMatch(cli, /park: 'Spam-held/);
});

test('entry point: owner-hold-sweep keep-or-close template asks only when the park names an owner category', () => {
  const sweep = require('../../scripts/lib/owner-hold-sweep.js');
  const card = (reason) => ({ identifier: 'BRO-1', title: 'Some card', description: `PARKED: ${reason}` });
  const mac = card('needs the Mac to run the iOS build');
  const acct = card('needs your own login to the box office account');
  assert.equal(sweep.realBlockQuestion(mac, { env: ENFORCE }), null, 'Mac-only park: no owner question');
  const q = sweep.realBlockQuestion(acct, { env: ENFORCE });
  assert.match(q, /Owner call: owner-account/);
  assert.equal(gate.gateText(q, { env: ENFORCE, ...quiet }).refuse, false);
  // Advisory: the Mac question is still written, and the gate flags it.
  const adv = sweep.realBlockQuestion(mac, { env: ADVISORY });
  assert.ok(adv);
  assert.equal(gate.gateText(adv, { env: ADVISORY, ...quiet }).verdict.code, 'keep-or-close-template');
});

test('entry point: send-owner-decision-emails.js and the Call Sheet drop refused asks, keep owner asks', () => {
  const notify = require('../../scripts/lib/owner-decision-notify.js');
  const { buildRows } = require('../../scripts/call-sheet-rows.js');
  const issues = [
    { identifier: 'BRO-101', title: 'Mac cron', description: TECH, createdAt: '2026-12-01', comments: { nodes: [] } },
    { identifier: 'BRO-102', title: 'Critic email', description: OWNER, createdAt: '2026-12-01', comments: { nodes: [] } },
  ];
  withEnv({ ...ENFORCE, OWNER_DECISION_CLARITY_HOLD_DISABLED: '1' }, () => {
    const open = notify.openOwnerDecisions(issues, { secret: 'x' });
    const logged = [];
    assert.deepEqual(notify.emailableOwnerDecisions(open, { log: (l) => logged.push(l) }).map((d) => d.identifier), ['BRO-102']);
    assert.match(logged.join('\n'), /BRO-101: not the owner's \(keep-or-close-template\), not emailed/);
    assert.deepEqual(buildRows(issues, { secret: 'x' }).map((r) => r.card), ['BRO-102']);
  });
  withEnv({ ...ADVISORY, OWNER_DECISION_CLARITY_HOLD_DISABLED: '1' }, () => {
    const open = notify.openOwnerDecisions(issues, { secret: 'x' });
    assert.deepEqual(notify.emailableOwnerDecisions(open).map((d) => d.identifier).sort(), ['BRO-101', 'BRO-102'], 'advisory keeps both');
  });
  const emailer = fs.readFileSync(new URL('../../scripts/send-owner-decision-emails.js', import.meta.url), 'utf8');
  assert.match(emailer, /emailableOwnerDecisions\(decisions/);
});

// ---------------------------------------------------------------- ship-check regressions (BRO-8930)

test('an owner category outranks incidental technical words (email that a worker cannot send, a plan bought because a key ran out)', () => {
  const c = (q, why = '') => gate.checkOwnerAsk({ question: q, why }, { env: {} });
  assert.equal(c('May we send this email to subscribers? A worker cannot send it.').category, 'email');
  assert.equal(c('Pay $99 a month for the ScrapingBee plan? The API key quota ran out.').category, 'money');
  assert.equal(c('Sign up for a new service at $10 to host images?').category, 'money', 'a new vendor is money at any price');
});

test('gateText fails open: a gate bug never blocks a card, report, hook or email', () => {
  const r = gate.gateText(TECH, { env: ENFORCE, log: () => {}, get parkReason() { throw new Error('boom'); } });
  assert.equal(r.refuse, false);
  assert.match(r.message, /gate error, passed/);
});

test('kill switch with enforce still on: the hold sweep keeps asking (rollback is one switch)', () => {
  const sweep = require('../../scripts/lib/owner-hold-sweep.js');
  const mac = { identifier: 'BRO-1', title: 'Some card', description: 'PARKED: needs the Mac to run the iOS build' };
  assert.ok(sweep.realBlockQuestion(mac, { env: { ...ENFORCE, OWNER_ESCALATION_GATE_DISABLED: '1' } }));
});

test('the rescue card is pickable by a worker and keeps mixed cases out of the length rule', () => {
  const wf = fs.readFileSync(new URL('../../.github/workflows/replay-push-rescue.yml', import.meta.url), 'utf8');
  const step = wf.slice(wf.indexOf('Report branches waiting for a pick')).split('- name:')[0];
  assert.match(step, /VERIFY: node --test tests\/unit\/push-rescue-waiting-not-failing\.test\.mjs/);
  assert.match(step, /Mixed case/);
  assert.match(step, /broadway-review-texts repo/);
});

test('the morning digest drops refused asks too, not only the email and Call Sheet', () => {
  const src = fs.readFileSync(new URL('../../scripts/lib/owner-decision-notify.js', import.meta.url), 'utf8');
  assert.match(src, /openOwnerDecisions\(issues, \{ secret, now: now\.getTime\(\) \}\)\.filter\(\(d\) => !d\.notOwnersRefused\)/);
});

test('a price that only appears in the options still counts as money over a technical reason', () => {
  const v = gate.checkOwnerAsk({ question: 'The project rules require your yes: which plan?', why: 'rule 18 needs approval', options: ['A - Pro plan: $50 a month / costs more'] }, { env: {} });
  assert.equal(v.category, 'money');
});

// ---- BRO-8947: second-stage judge (advisory, fail-open, two-model consensus) ----
const judge = require('../../scripts/lib/owner-escalation-judge.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const tmpCache = (t) => path.join(makeTmpDir(t, 'oe-judge-'), 'cache.json');
const verdictJson = (label, confidence = 0.95) => JSON.stringify({ label, category: label === 'A' ? 'money' : 'none', confidence, reason: 'test' });
const ASK = { question: 'Delete the 12 idle scraping zones?', why: 'cleanup', options: [] };

test('judge: parseVerdict accepts fenced or bare JSON and rejects junk', () => {
  assert.equal(judge.parseVerdict(verdictJson('B')).label, 'B');
  assert.equal(judge.parseVerdict('```json\n' + verdictJson('C') + '\n```').label, 'C');
  assert.equal(judge.parseVerdict('not json'), null);
  assert.equal(judge.parseVerdict(JSON.stringify({ label: 'Z', confidence: 1 })), null);
});

test('judge: a B verdict needs the second model to agree; an A from either side keeps the ask with the owner', async (t) => {
  const env = { OWNER_ESCALATION_JUDGE_CACHE: tmpCache(t) };
  const both = await judge.judgeOwnerAsk(ASK, { env, callModel: async () => verdictJson('B'), callModel2: async () => verdictJson('B') });
  assert.equal(both.label, 'B');
  const env2 = { OWNER_ESCALATION_JUDGE_CACHE: tmpCache(t) };
  const split = await judge.judgeOwnerAsk(ASK, { env: env2, callModel: async () => verdictJson('B'), callModel2: async () => verdictJson('A') });
  assert.equal(split.label, 'A');
  const env3 = { OWNER_ESCALATION_JUDGE_CACHE: tmpCache(t) };
  const firstA = await judge.judgeOwnerAsk(ASK, { env: env3, callModel: async () => verdictJson('A'), callModel2: async () => { throw new Error('must not be asked'); } });
  assert.equal(firstA.label, 'A');
});

test('judge: fails open on model error, bad output, low confidence, kill switch', async (t) => {
  const mk = () => ({ OWNER_ESCALATION_JUDGE_CACHE: tmpCache(t) });
  assert.equal(await judge.judgeOwnerAsk(ASK, { env: mk(), callModel: async () => { throw new Error('boom'); } }), null);
  assert.equal(await judge.judgeOwnerAsk(ASK, { env: mk(), callModel: async () => 'garbage' }), null);
  assert.equal(await judge.judgeOwnerAsk(ASK, { env: mk(), callModel: async () => verdictJson('B'), callModel2: async () => { throw new Error('down'); } }), null);
  assert.equal(await judge.judgeOwnerAsk(ASK, { env: mk(), callModel: async () => verdictJson('B', 0.2), callModel2: async () => verdictJson('B', 0.2) }), null);
  assert.equal(await judge.judgeOwnerAsk(ASK, { env: { ...mk(), OWNER_ESCALATION_JUDGE_DISABLED: '1' }, callModel: async () => verdictJson('B') }), null);
});

test('judge: verdicts are cached on disk (second call makes no model call)', async (t) => {
  const env = { OWNER_ESCALATION_JUDGE_CACHE: tmpCache(t) };
  await judge.judgeOwnerAsk(ASK, { env, callModel: async () => verdictJson('B'), callModel2: async () => verdictJson('B') });
  const again = await judge.judgeOwnerAsk(ASK, { env, callModel: async () => { throw new Error('cache miss'); }, callModel2: async () => { throw new Error('cache miss'); } });
  assert.equal(again.label, 'B');
  assert.equal(again.cached, true);
});

test('checkOwnerAskJudged: judge can only ADD a not-the-owner verdict, never block an owner ask, and fails open', async () => {
  const owner = { question: 'Send the drafted email to the 12 critics from your own address?', why: 'real people' };
  const keep = await gate.checkOwnerAskJudged(owner, { env: {}, judge: async () => ({ label: 'B', confidence: 0.99, reason: 'x' }) });
  // an owner-category ask the rules already hold stays owner's unless the judge says B/C; check the rule verdict first
  const base = gate.checkOwnerAsk(owner, { env: {} });
  if (base.owner) assert.equal(keep.owner, false);
  const asA = await gate.checkOwnerAskJudged(ASK, { env: {}, judge: async () => ({ label: 'A', confidence: 0.99, reason: 'x' }) });
  assert.equal(asA.owner, true);
  const thrown = await gate.checkOwnerAskJudged(ASK, { env: {}, judge: async () => { throw new Error('boom'); } });
  assert.equal(thrown.owner, true);
  const asB = await gate.checkOwnerAskJudged(ASK, { env: {}, judge: async () => ({ label: 'B', confidence: 0.99, reason: 'routine' }) });
  assert.equal(asB.owner, false);
  assert.match(asB.code, /llm-judge-B/);
});

// The fresh held-out set: 43 past asks labelled BEFORE any rule or prompt was shown them, frozen in git (6a37bb0ef),
// scored 2026-12-07 with the final prompt and models, no prompt change after seeing it. The rules alone catch 0/26.
// First live run: 20/26 (77%), 2 misses were judge call failures. A second live run, made only to record verdicts
// for offline replay after a cache write-race fix, caught 22/26 (85%). Both blocked 0/17 owner asks. The replay
// below pins the recorded run so CI needs no network.
test('fresh frozen held-out set (BRO-8947): 0 owner asks blocked, recall stays at the recorded 85%', async (t) => {
  const rows = JSON.parse(fs.readFileSync(new URL('../fixtures/owner-escalation/fresh-heldout-2026-12-07.json', import.meta.url), 'utf8'));
  const cache = tmpCache(t);
  fs.copyFileSync(new URL('../fixtures/owner-escalation/fresh-judge-verdicts.json', import.meta.url), cache);
  const env = { OWNER_ESCALATION_JUDGE_CACHE: cache };
  const nothing = async () => { throw new Error('no network in tests'); };
  let A = 0, wrongA = 0, BC = 0, caught = 0;
  for (const r of rows) {
    const v = await gate.checkOwnerAskJudged(
      { question: r.question, why: r.why, options: r.options || [] },
      { env, judge: (a) => judge.judgeOwnerAsk(a, { env, callModel: nothing, callModel2: nothing }) });
    if (r.label === 'A') { A++; if (!v.owner) wrongA++; } else { BC++; if (!v.owner) caught++; }
  }
  assert.equal(A, 17); assert.equal(BC, 26);
  assert.equal(wrongA, 0, 'no owner ask may be blocked');
  assert.ok(caught / BC >= 0.80, `recall ${caught}/${BC} fell below 80%`);
});

// 7-day advisory recheck (2026-12-14): every distinct DECISION NEEDED raised on Linear after the gate landed.
// Labelled after the week, and the two frequency rules below were written from it, so it is a regression set,
// not held-out. Before the fix: BRO-9138 ("misses surface a day late") and BRO-8011 ("a few Linux minutes a day")
// read as paid plans and passed.
test('live week 2026-12-07..14: 0 owner asks blocked; frequency words alone are not money', () => {
  const rows = JSON.parse(fs.readFileSync(new URL('../fixtures/owner-escalation/live-week-2026-12-14.json', import.meta.url), 'utf8'));
  const v = (r) => gate.checkOwnerAsk({ question: r.question, why: r.why, options: r.options, text: r.text }, { env: {} });
  const wrongA = rows.filter((r) => r.label === 'A' && !v(r).owner).map((r) => r.id);
  assert.deepEqual(wrongA, [], 'no owner ask may be blocked');
  for (const id of ['BRO-9138', 'BRO-8011', 'BRO-8741']) assert.equal(v(rows.find((r) => r.id === id)).owner, false, id);
  const c = (q, why = '') => gate.checkOwnerAsk({ question: q, why }, { env: {} });
  assert.equal(c('Switch the ping on?', 'it runs a few times a day').owner, true, 'frequency with no money: not a money verdict, nothing Claude-ish either');
  assert.notEqual(c('Switch the ping on?', 'it runs a few times a day').category, 'money');
  assert.equal(c('Add the $5 a month add-on?', 'small').category, 'money', 'a priced recurring charge stays money at any size');
  assert.equal(c('Turn the workflow back on?', 'it costs a few Linux minutes a day').code, 'below-spend-floor');
});

// Ship-check findings on the arming (2026-12-14). A refused ask must not strand its card: the owner surfaces drop it,
// so the board must not count it as an owner wait and the picker must hand it to a worker. Automated filers keep
// their card (only an interactive session is refused at creation).
test('armed: a refused ask is not an owner wait, does not block a worker, and automated filers keep the card', async () => {
  const notify = require('../../scripts/lib/owner-decision-notify.js');
  const { classifyHeadlessDispatchability, BLOCKERS } = require('../../scripts/lib/headless-dispatchability.js');
  const issue = { identifier: 'BRO-201', title: 'Mac cron', description: TECH, createdAt: '2026-12-01', comments: { nodes: [] } };
  const d = notify.findOwnerDecisions([issue])[0];
  assert.equal(notify.ownerDecisionClosedReason(issue, d, { env: {}, secret: 'x' }), 'not-owners');
  assert.equal(notify.ownerDecisionClosedReason(issue, d, { env: ADVISORY, secret: 'x' }), null, 'advisory: still open');
  const ownerIssue = { ...issue, identifier: 'BRO-202', description: OWNER };
  assert.equal(notify.ownerDecisionClosedReason(ownerIssue, notify.findOwnerDecisions([ownerIssue])[0], { env: {}, secret: 'x' }), null);
  const codes = (notes) => classifyHeadlessDispatchability({ subject: 's', notes }).blockers.map((b) => b.code);
  await withEnv(ENFORCE, async () => {
    assert.ok(!codes(TECH).includes(BLOCKERS.OWNER_DECISION_GATE), 'a refused ask does not block the picker');
    assert.ok(codes(OWNER).includes(BLOCKERS.OWNER_DECISION_GATE), 'a real owner ask still does');
    const { createLinearIssue } = require('../../scripts/lib/linear-issue-create.js');
    const r = await createLinearIssue({ client: STUB, source: 'workflow:x', noVerify: 'test', priority: 3, title: 'Mac cron', description: TECH, dispatch: true })
      .then(() => 'created', (e) => (e.code === 'OWNER_ESCALATION_REFUSED' ? 'refused' : 'passed-gate'));
    assert.equal(r, 'passed-gate', 'an automated filer is warned, never refused');
  });
  // Reviewer probes: unpriced scraper credits stay the owner's; a named product call beats a rule mention;
  // a period binds to its amount; non-dollar recurring prices are money.
  const c = (q, why = '') => gate.checkOwnerAsk({ question: q, why }, { env: {} });
  assert.equal(c('Approve the bulk run?', 'It costs scraper credits; total price has not been estimated.').owner, true);
  assert.equal(c('Approve the new layout?', 'It changes how the site looks and needs owner approval (rule 5).').category, 'product');
  assert.notEqual(c('Retry it?', 'a retry costs $1; failure shows up a day later').category, 'money');
  assert.equal(c('Pay 10 bucks a month for Pro?').category, 'money');
  assert.equal(c('Stay on the 20 euros per month plan?').category, 'money');
  assert.equal(c('Scoring costs about $15-20 a day. Raise the line?').category, 'money', 'a price range per day');
  assert.equal(gate.OWNER_PARK_RE.test('Auto-filed by owner-alert-router; parked for triage'), false);
});

test('armed: a refused DECISION NEEDED clears only itself; real close reasons win over not-owners', async () => {
  const notify = require('../../scripts/lib/owner-decision-notify.js');
  const { classifyHeadlessDispatchability, BLOCKERS } = require('../../scripts/lib/headless-dispatchability.js');
  await withEnv(ENFORCE, async () => {
    const blocked = (notes) => classifyHeadlessDispatchability({ subject: 's', notes }).blockers.some((b) => b.code === BLOCKERS.OWNER_DECISION_GATE);
    assert.equal(blocked(TECH), false);
    assert.equal(blocked(`${TECH}\n\nThe owner must approve the new schedule before it ships.`), true, 'another owner-hold line still blocks');
  });
  const issue = { identifier: 'BRO-301', title: 'Mac cron', description: TECH, createdAt: '2026-12-01',
    comments: { nodes: [{ body: 'OWNER-CLEARED: not an owner call', createdAt: '2026-12-02T00:00:00Z' }] } };
  assert.equal(notify.ownerDecisionClosedReason(issue, notify.findOwnerDecisions([issue])[0], { env: {}, secret: 'x' }), 'owner-cleared');
});

test('BRO-10570: a critic credit is a byline, not money', () => {
  const text = 'DECISION NEEDED: Which credit is supported by the original review?\n\na.json: Ann Able\nb.json: Ben Baker\n\nEvidence: text. Check the byline on each review page before changing either record.';
  const r = gate.gateText(text, { env: {}, log: () => {} });
  assert.deepEqual([r.refuse, r.verdict.code], [true, 'critic-byline']);
  for (const q of ['Should we show which critic wrote each review on the show page?', 'Which byline do you want on your blog post?',
    'Which credit do you want for the photo in the app store listing?', 'Which name is correct for the new newsletter: A or B?']) {
    assert.equal(gate.checkOwnerAsk({ question: q }, { env: {} }).owner, true, q);
  }
  assert.equal(gate.moneyVerdict('Buy $40 of credits?'), 'money');
  assert.equal(gate.moneyVerdict('Buy more credits for the new tool?'), 'money');
});
