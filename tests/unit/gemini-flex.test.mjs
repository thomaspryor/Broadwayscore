// BRO-10486: the half-price lane may never cost an answer, and never touches work that puts reviews on the site.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { toFlex, flexFetch } = require('../../scripts/lib/gemini-flex.js');
const URL_ = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent';
const init = (extra = {}) => ({ method: 'POST', body: '{"contents":[]}', ...extra });
const json = (status, body = {}) => new Response(JSON.stringify(body), { status });
/** lane(init) answers the flex try; the standard call always answers 200 {std:true}. */
function server(lane) {
  const calls = [];
  const f = async (url, i) => { const flex = JSON.parse(i.body).serviceTier === 'flex'; calls.push({ flex, i }); return flex ? lane(i) : json(200, { std: true }); };
  f.calls = calls;
  return f;
}

test('only a Gemini generateContent call with a JSON body is moved, and nothing else in it changes', () => {
  assert.deepEqual(JSON.parse(toFlex(URL_, init()).body), { contents: [], serviceTier: 'flex' });
  assert.equal(toFlex('https://api.openai.com/v1/chat/completions', init()), null);
  assert.equal(toFlex(URL_.replace(':generateContent', ':batchGenerateContent'), init()), null);
  assert.equal(toFlex(URL_, { method: 'GET' }), null);
  assert.equal(toFlex(URL_, init({ body: 'not json' })), null);
  assert.equal(toFlex(URL_, init({ body: '{"serviceTier":"standard"}' })), null, 'the caller already chose');
});

test('an answer from the lane is used; a real refusal of the request is the caller\'s answer', async () => {
  const ok = server(() => json(200, { flex: true }));
  assert.deepEqual(await (await flexFetch(ok, URL_, init())).json(), { flex: true });
  assert.equal(ok.calls.length, 1);
  const bad = server(() => json(400, { error: { message: 'image too large' } }));
  assert.equal((await flexFetch(bad, URL_, init())).status, 400);
  assert.equal(bad.calls.length, 1, 'not paid for twice');
});

test('a full, broken or hanging lane falls back to the caller\'s own request', async () => {
  const hang = (i) => new Promise((_, rej) => { const t = setInterval(() => {}, 50); i.signal.addEventListener('abort', () => { clearInterval(t); rej(new Error('aborted')); }); });
  const lanes = { full: () => json(503), limited: () => json(429), refused: () => json(400, { error: { message: 'service_tier flex is not supported for this model' } }), dropped: () => { throw new Error('socket hang up'); }, hang };
  for (const [name, lane] of Object.entries(lanes)) {
    const f = server(lane);
    const sent = init();
    const r = await flexFetch(f, URL_, sent, { patienceMs: 60 });
    assert.deepEqual(await r.json(), { std: true }, name);
    assert.equal(f.calls.length, 2, name);
    assert.equal(f.calls[1].i.body, sent.body, name);
  }
});

test('the caller\'s own abort is passed on, never retried', async () => {
  const f = server((i) => new Promise((_, rej) => i.signal.addEventListener('abort', () => rej(new Error('caller gave up')))));
  const c = new AbortController();
  setTimeout(() => c.abort(), 30);
  await assert.rejects(flexFetch(f, URL_, init({ signal: c.signal }), { patienceMs: 5000 }), /caller gave up/);
  assert.equal(f.calls.length, 1);
});

test('after 3 failures in a row the process stays on the standard lane', async () => {
  const f = server(() => json(503));
  const state = { fails: 0 };
  for (let i = 0; i < 5; i++) await flexFetch(f, URL_, init(), { state });
  assert.equal(f.calls.filter((c) => c.flex).length, 3);
});

test('a lane that answers only every other call is dropped after 10 misses in all', async () => {
  let n = 0;
  const f = server(() => (n++ % 2 ? json(200) : json(503)));
  const state = { fails: 0 };
  for (let i = 0; i < 40; i++) await flexFetch(f, URL_, init(), { state });
  assert.equal(f.calls.filter((c) => c.flex).length, 19);
});

test('a request given up on is reported, because Google may still bill it; a refused one is not', async () => {
  const gone = [];
  const state = () => ({ fails: 0, onAbandoned: (u) => gone.push(u) });
  const hang = server((i) => new Promise((_, rej) => { const t = setInterval(() => {}, 50); i.signal.addEventListener('abort', () => { clearInterval(t); rej(new Error('x')); }); }));
  await flexFetch(hang, URL_, init(), { patienceMs: 40, state: state() });
  assert.equal(gone.length, 1);
  await flexFetch(server(() => json(503)), URL_, init(), { state: state() });
  assert.equal(gone.length, 1);
  // Headers arrived, then the body hung: the meter has already counted that call.
  const slowBody = server((i) => ({ ok: true, status: 200, text: () => new Promise((_, rej) => { const t = setInterval(() => {}, 50); i.signal.addEventListener('abort', () => { clearInterval(t); rej(new Error('x')); }); }) }));
  const st = state(); let first = true;
  const f = (u, i) => (first ? (first = false, slowBody(u, i)) : json(200));
  await flexFetch(f, URL_, init(), { patienceMs: 40, state: st });
  assert.equal(st.fails, 1);
  assert.equal(gone.length, 1);
});

/** The real scripts' Gemini call in a child process, with a stub server behind the meter. */
function child(env, code) {
  const stub = `const seen=[];globalThis.fetch=async(u,i)=>{const b=JSON.parse(i.body);seen.push(b.serviceTier||'standard');return new Response(JSON.stringify({candidates:[{content:{parts:[{text:'{"score":80}'}]}}],usageMetadata:{promptTokenCount:10,candidatesTokenCount:5,serviceTier:b.serviceTier||'standard'}}),{status:200})};`;
  const e = { ...process.env, GEMINI_API_KEY: 'k', GEMINI_USAGE_LEDGER_PATH: path.join(makeTmpDir(after, 'flex-'), 'ledger.jsonl'), GEMINI_FLEX: '', ...env };
  return spawnSync(process.execPath, ['-e', `${stub}${code}`], { cwd: ROOT, encoding: 'utf8', env: e });
}
const METER = `require('./scripts/lib/gemini-usage-ledger.js').install();`;
const CALL = `fetch('${URL_}',{method:'POST',body:'{}'}).then(()=>console.log('SEEN '+seen.join()));`;

test('GEMINI_FLEX=1 moves every Gemini fetch in the process; without it nothing moves', () => {
  assert.match(child({ GEMINI_FLEX: '1' }, METER + CALL).stdout, /SEEN flex$/m);
  assert.match(child({}, METER + CALL).stdout, /SEEN standard$/m);
});

test('the two callers that used https.request, which neither the meter wrap nor this lane covers, now use fetch', () => {
  for (const f of ['scripts/extract-pull-quotes.js', 'scripts/lib/llm-score-extractor.js']) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(src, /await fetch\([^)]*(gemini|generativelanguage|url)/i, f);
    assert.doesNotMatch(src, /hostname: *['"]generativelanguage/, f);
  }
});

test('catch-up steps only: no workflow that gathers, scores or publishes new reviews sets GEMINI_FLEX', () => {
  const ALLOWED = ['audit-live-show-art.yml', 'extract-pull-quotes.yml', 'fetch-all-image-formats.yml', 'recover-explicit-ratings.yml', 'star-band-backfill.yml'];
  const dir = path.join(ROOT, '.github', 'workflows');
  const users = fs.readdirSync(dir).filter((f) => f.endsWith('.yml') && /GEMINI_FLEX/.test(fs.readFileSync(path.join(dir, f), 'utf8')));
  assert.deepEqual(users, ALLOWED, 'new reviews stay at full speed: add a workflow here only if nobody waits for its result');
  for (const f of users) {
    const s = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const m of s.matchAll(/^( *)GEMINI_FLEX:/gm)) assert.ok(m[1].length >= 10, `${f}: step env only, never the whole workflow or job`);
  }
});
