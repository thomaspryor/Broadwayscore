// LIVE-DATA-LANE: the imported callers read venue and critic-alias data files, which bot data commits change
// BRO-9875: the six direct callers on CLAUDE_HAIKU must send the same request as
// before on Haiku 4.5, a request Haiku 5.5 accepts, and read a reply whose first
// block is not text. Then the comparison's own verdict and call accounting.
// No network: https.request and fetch to the Claude API are replaced.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const fs = require('node:fs');
const https = require('node:https');
const { CLAUDE_HAIKU: OLD, CLAUDE_HAIKU_5: NEW } = require('../../scripts/lib/models.js');

const sent = [];
let replyText = '';
const reply = () => ({
  content: [{ type: 'thinking', thinking: 'hm' }, { type: 'text', text: replyText }],
  usage: { input_tokens: 10, output_tokens: 5 }, stop_reason: 'end_turn',
});
const real = { request: https.request, fetch: globalThis.fetch, read: fs.readFileSync, key: process.env.ANTHROPIC_API_KEY };
let callers;

before(() => {
  process.env.ANTHROPIC_API_KEY = 'test-key';
  https.request = (...a) => {
    const cb = a.find(x => typeof x === 'function');
    const req = new EventEmitter();
    let body = '';
    Object.assign(req, {
      write: (d) => { body += d; }, setTimeout: () => req, destroy: () => req,
      end: (d) => {
        if (d) body += d;
        sent.push(JSON.parse(body));
        const res = Object.assign(new EventEmitter(), { statusCode: 200, headers: {}, setEncoding() {} });
        setImmediate(() => { cb(res); res.emit('data', JSON.stringify(reply())); res.emit('end'); });
        return req;
      },
    });
    return req;
  };
  globalThis.fetch = async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return new Response(JSON.stringify(reply()), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  // shows.json is private data; the touring script reads it on load.
  fs.readFileSync = (p, ...rest) => (/[\\/]data[\\/]shows\.json$/.test(String(p)) ? '{"shows":[]}' : real.read(p, ...rest));
  const touring = require('../../scripts/audit-touring-contamination.js');
  const fix = require('../../scripts/auto-fix-show-data.js');
  const email = require('../../scripts/autonomous-email.js');
  const cast = require('../../scripts/backfill-cast-web.js');
  const dates = require('../../scripts/backfill-llm-dates.js');
  const card = require('../../scripts/enrich-card-acceptance.js');
  callers = [
    { name: 'audit-touring-contamination', call: o => touring.callClaude('sys', 'p', o), text: 'hi', want: 'hi', old: { max_tokens: 400, temperature: 0.1, system: 'sys' } },
    { name: 'auto-fix-show-data', call: o => fix.callClaudeAPI('p', 300, o.model, o), text: 'hi', want: 'hi', old: { max_tokens: 300 } },
    { name: 'autonomous-email', call: o => email.generatePlainLanguageText({ name: 'n' }, o), text: 'hi', want: 'hi', old: { max_tokens: 300 } },
    { name: 'backfill-cast-web', call: o => cast.callAnthropic('p', 'k', o), text: '[{"name":"Ann Lee"}]', want: [{ name: 'Ann Lee' }], old: { max_tokens: 2000, temperature: 0.1 } },
    { name: 'backfill-llm-dates', call: o => dates.extractDateWithLLM('h', 'Outlet', 'Show', o), text: '2024-03-02', want: '2024-03-02', old: { max_tokens: 50 } },
    { name: 'enrich-card-acceptance', call: o => card.callAnthropic('p', 'k', o), text: 'hi', want: 'hi', old: { max_tokens: 600 } },
  ];
});
after(() => {
  https.request = real.request; globalThis.fetch = real.fetch; fs.readFileSync = real.read;
  if (real.key === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = real.key;
});

test('each caller: 4.5 request unchanged, 5.5 request accepted, answer read past a thinking block', async () => {
  for (const c of callers) {
    replyText = c.text;
    for (const model of [OLD, NEW]) {
      sent.length = 0;
      const used = [];
      assert.deepEqual(await c.call({ model, onUsage: (u, m) => used.push([u.input_tokens, m]) }), c.want, `${c.name} ${model} answer`);
      assert.equal(sent.length, 1, `${c.name}: one request`);
      assert.deepEqual(used, [[10, model]], `${c.name}: usage reported`);
      const { messages, ...body } = sent[0];
      assert.equal(messages.length, 1);
      assert.equal(messages[0].role, 'user');
      if (model === OLD) assert.deepEqual(body, { model, ...c.old }, `${c.name}: 4.5 body`);
      else {
        assert.equal('temperature' in body, false, `${c.name}: 5.5 rejects temperature`);
        assert.deepEqual(body.thinking, { type: 'disabled' }, c.name);
        assert.equal(body.max_tokens, Math.ceil(c.old.max_tokens * 1.3), c.name);
      }
    }
  }
});

const { scoreJob, runInput, compareCallers, spread, CALLERS } = require('../../scripts/evals/haiku-callers-compare.js');
const runs = (...lists) => lists.map((results, i) => ({ model: i < 2 ? OLD : NEW, results }));
const fill = (n, x) => Array.from({ length: n }, () => x);

test('every Pending CLAUDE_HAIKU caller has a comparison', () => {
  const ex = require('../../scripts/lib/direct-api-callers-exceptions.json');
  const pending = Object.entries(ex).filter(([k, v]) => k.endsWith(':CLAUDE_HAIKU') && v.startsWith('Pending')).map(([k]) => k.replace(/^scripts\/|\.js:CLAUDE_HAIKU$/g, ''));
  for (const p of pending) assert.ok(CALLERS[p], `${p} has no job in haiku-callers-compare.js`);
});

test('scoreJob: equal runs pass; each rule can fail the job', () => {
  const good = fill(10, { label: 'a', score: 1, bad: 0 });
  assert.equal(scoreJob(runs(good, good, good, good)).pass, true);
  assert.deepEqual(scoreJob(runs(...fill(4, good.slice(0, 9)))).failures, ['only 9 inputs']);
  assert.deepEqual(scoreJob(runs(good, good, good, [null, ...good.slice(1)])).failures, ['unanswered inputs']);
  const low = [...fill(8, { label: 'a', score: 1, bad: 0 }), ...fill(2, { label: 'a', score: 0, bad: 0 })];
  assert.deepEqual(scoreJob(runs(good, good, low, low)).failures, ['score dropped']);
  const zero = fill(10, { label: 'a', score: 0, bad: 0 });
  assert.deepEqual(scoreJob(runs(zero, zero, zero, zero)).failures, ['old model scores too low to compare']);
  assert.equal(scoreJob(runs(zero, zero, zero, zero), { minOldScore: 0 }).pass, true);
  // With a low old score the slack shrinks with it: 2 right answers may not become 0 or 1.
  const two = [...fill(2, { label: 'a', score: 1, bad: 0 }), ...fill(8, { label: 'a', score: 0, bad: 0 })];
  const justOne = [two[0], ...two.slice(1).map(x => ({ ...x, score: 0 }))];
  assert.deepEqual(scoreJob(runs(two, two, justOne, justOne), { minOldScore: 0 }).failures, ['score dropped']);
  const harm = [...fill(8, { label: 'a', score: 1, bad: 0 }), ...fill(2, { label: 'a', score: 1, bad: 1 })];
  assert.deepEqual(scoreJob(runs(good, good, harm, harm)).failures, ['more harmful outcomes']);
  const a = fill(10, { label: 'a' });
  const drift = [...fill(8, { label: 'a' }), ...fill(2, { label: 'b' })];
  assert.equal(scoreJob(runs(a, a, a, a)).pass, true);
  assert.match(scoreJob(runs(a, a, drift, drift)).failures[0], /agreement below/);
  assert.equal(scoreJob([]).pass, false);
});

test('runInput: a swallowed failure is unanswered, failed calls are charged, the cap stops calls', async () => {
  const charged = [];
  const meter = { canSpend: () => true, record: u => charged.push(u) };
  const swallow = { run: async (_x, { call }) => { try { await call(async () => null); } catch { /* as enrichOneCard does */ } return { score: 1 }; } };
  const tally = { errors: {}, missed: {} };
  assert.equal(await runInput(swallow, {}, NEW, meter, tally, async () => {}), null);
  assert.equal(charged.length, 3);
  assert.deepEqual(tally.missed, { [NEW]: 3 });
  assert.equal(tally.errors['gave up: no answer'], 1);
  let calls = 0;
  const one = { run: async (_x, { call }) => ({ label: await call(async () => { calls++; return 'x'; }) }) };
  const capped = { errors: {}, missed: {} };
  assert.equal(await runInput(one, {}, NEW, { canSpend: () => false, record() {} }, capped, async () => {}), null);
  assert.equal(calls, 0);
  assert.deepEqual(capped, { errors: { 'gave up: spend cap reached': 1 }, missed: {} });
  assert.deepEqual(await runInput(one, {}, NEW, meter, { errors: {}, missed: {} }, async () => {}), { label: 'x' });
  assert.deepEqual(spread([1, 2, 3, 4, 5, 6], 3), [1, 3, 5]);
});

const quiet = { perJob: 10, meter: { canSpend: () => true, record() {} }, wait: async () => {}, log() {} };
const ids = n => Array.from({ length: n }, (_, i) => ({ id: String(i) }));
// Each call answers, except the first try of every input whose model is in `flaky`.
const flakyJob = (flaky, extra = {}) => () => {
  const tried = new Set();
  return {
    inputs: n => ids(n),
    run: async (x, { call }) => ({ score: 1, label: await call(async ({ model }) => {
      const key = `${model}/${x.id}`;
      if (flaky.includes(model) && !tried.has(key)) { tried.add(key); throw new Error('HTTP 529'); }
      return 'a';
    }) }),
    ...extra,
  };
};

test('a retry that succeeds still counts: more missed attempts on the new model means STAY', async () => {
  const out = await compareCallers({ steady: { j: flakyJob([]) }, newFlaky: { j: flakyJob([NEW]) }, oldFlaky: { j: flakyJob([OLD]) } }, quiet);
  assert.equal(out.steady.verdict, 'MOVE');
  assert.equal(out.newFlaky.verdict, 'STAY');
  assert.deepEqual(out.newFlaky.jobs.j.unanswered, [0, 0, 0, 0]);
  assert.equal(out.newFlaky.jobs.j.missedNew, 10);
  assert.deepEqual(out.newFlaky.jobs.j.failures, ['new model missed more call attempts']);
  assert.equal(out.oldFlaky.verdict, 'MOVE');
  // A missed attempt by the fixed old-model judge is not held against the new model.
  const judged = { inputs: n => ids(n), run: async (_x, { call }) => { try { await call(async () => null, undefined, OLD); } catch { /* unanswered */ } return { score: 1 }; } };
  const j = (await compareCallers({ c: { j: () => judged } }, quiet)).c.jobs.j;
  assert.equal(j.missedNew, 0);
  assert.ok(j.missedOld > 0);
});

test('input selection that throws makes its caller STAY and the rest still report', async () => {
  const lines = [];
  const broken = () => ({ inputs() { throw new Error('gh: HTTP 502'); }, run() {} });
  const out = await compareCallers({ a: { bad: broken, good: flakyJob([]) }, b: { good: flakyJob([]) } }, { ...quiet, log: l => lines.push(l) });
  assert.equal(out.a.verdict, 'STAY');
  assert.equal(out.a.jobs.bad.crashed, 'gh: HTTP 502');
  assert.equal(out.a.jobs.good.pass, true);
  assert.equal(out.b.verdict, 'MOVE');
  assert.ok(lines.includes('a: STAY on CLAUDE_HAIKU'));
  const dry = await compareCallers({ a: { bad: broken } }, { ...quiet, dryRun: true });
  assert.equal(dry.a.jobs.bad.crashed, 'gh: HTTP 502');
});

test('a job that needs a person is PENDING, never MOVE; its own input check can fail it', async () => {
  const lines = [];
  const out = await compareCallers({
    email: { j: flakyJob([], { humanRead: true }) }, touring: { j: flakyJob([], { check: () => ['only 2 wrong-production inputs'] }) },
  }, { ...quiet, log: l => lines.push(l) });
  assert.equal(out.email.verdict, 'PENDING');
  assert.ok(!lines.some(l => l.startsWith('email') && l.includes('MOVE')));
  assert.equal(out.touring.verdict, 'STAY');
  assert.equal(CALLERS['autonomous-email'].plainLanguage().humanRead, true);
});
