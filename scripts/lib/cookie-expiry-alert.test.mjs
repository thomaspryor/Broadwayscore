import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
const A = require('./cookie-expiry-alert.js');
const { checkAuthExpiry } = require('../check-cookie-health.js');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const NOW = Date.now() / 1000;
const NYT_AUTH = ['NYT-S', 'nyt-a'];
const cookies = (expires) => NYT_AUTH.map(name => ({ name, value: 'x', expires }));

// Build a layer-2 result exactly the way check-cookie-health.js main() does.
function layer2(name, expires) {
  const auth = checkAuthExpiry(cookies(expires), NYT_AUTH);
  return { name, status: auth.status, message: auth.message, isCritical: true, layer: 2, authDays: auth.authDays };
}

function fakeRouter() {
  const routed = [], resolved = [];
  return {
    routed, resolved,
    routeAlert: async (o) => { routed.push(o); return o.deferFilingHours ? { ok: true, deferred: true } : { ok: true }; },
    resolveCondition: (k, o) => { resolved.push([k, o && o.reason]); return true; },
    log: { error() {} },
  };
}

test('the Oct 27 NYT state (both auth cookies expired) reaches the router as an auto card, held for the Mac renewal (BRO-6628, BRO-7757)', async () => {
  const results = [layer2('nytimes', NOW - 86400)];
  assert.equal(results[0].status, 'fail');
  assert.equal(results[0].authDays, -1);
  const r = fakeRouter();
  const out = await A.routeCookieAlerts(results, 1, r);
  assert.deepEqual([out.routed, out.waiting], [[], ['nytimes']]);
  assert.equal(r.routed.length, 1);
  const o = r.routed[0];
  assert.equal(o.deferFilingHours, A.RENEWAL_GRACE_HOURS);
  assert.equal(o.conditionKey, 'cookie-health:t1-auth-expired:nytimes');
  assert.equal(o.disposition, 'auto', 'files a Linear card, not a digest line');
  assert.match(o.title, /nytimes auth cookies are EXPIRED/);
  assert.match(o.description, /BRO-6590/, 'tells the worker not to renew from CI');
});

test('<1d left files a card only for an outlet nothing renews by itself (BRO-7757)', async () => {
  const results = [layer2('nytimes', NOW + 3600 * 6), layer2('wsj', NOW + 3600 * 6)];
  assert.deepEqual(results.map(r => r.status), ['fail', 'fail']);
  const out = await A.routeCookieAlerts(results, 1, fakeRouter());
  assert.deepEqual([out.routed, out.waiting], [['wsj'], []]);
});

test('healthy T1 cookies file nothing and resolve any open incident', async () => {
  const r = fakeRouter();
  const out = await A.routeCookieAlerts([layer2('nytimes', NOW + 40 * 86400)], 1, r);
  assert.deepEqual(out.routed, []);
  assert.deepEqual(r.resolved, [['cookie-health:t1-auth-expired:nytimes', 'cookies healthy again']]);
});

// BRO-5628 replay (via BRO-7079): The Stage's login died before the De
// Profundis opening and nothing paged, because only T1 Layer-2 expiry routed.
test('a critical non-T1 outlet with expired cookies files a warn card (BRO-5628)', async () => {
  const r = fakeRouter();
  const out = await A.routeCookieAlerts([layer2('thestage', NOW - 86400), layer2('wsj', NOW + 40 * 86400)], 1, r);
  assert.deepEqual(out.waiting, ['thestage']);
  assert.equal(r.routed[0].severity, 'warn');
  assert.equal(r.routed[0].conditionKey, A.conditionKeyFor('thestage'));
  assert.ok(r.resolved.some(([k]) => k === A.conditionKeyFor('wsj')));
});

test('a Layer-3 live-access failure files a warn card even for T1; warn-level results do not', async () => {
  const live = { name: 'thestage', layer: 3, status: 'fail', message: 'logged out', isCritical: true };
  const t1live = { name: 'nytimes', layer: 3, status: 'fail', message: 'paywalled', isCritical: true };
  const warn = { name: 'variety', layer: 2, status: 'warn', authDays: 9, isCritical: true };
  assert.deepEqual(A.findCookieFailures([live, t1live, warn], 1).map(r => r.name), ['thestage', 'nytimes']);
  const r = fakeRouter();
  await A.routeCookieAlerts([live, t1live], 1, r);
  assert.deepEqual(r.routed.map(o => o.severity), ['warn', 'warn']);
  assert.match(r.routed[0].title, /live access check/);
});

test('an outlet failing both ways reports the auth expiry; non-critical outlets and skips are ignored', () => {
  const live = { name: 'nytimes', layer: 3, status: 'fail', message: 'x', isCritical: true };
  const auth = layer2('nytimes', NOW - 86400);
  const out = A.findCookieFailures([live, auth], 1);
  assert.equal(out.length, 1);
  assert.equal(out[0].layer, 2);
  const minor = { name: 'playbill', layer: 2, status: 'fail', authDays: -1, isCritical: false, message: 'x' };
  const skip = { name: 'wsj', layer: 3, status: 'skip', isCritical: true };
  assert.deepEqual(A.findCookieFailures([minor, skip], 1), []);
  assert.deepEqual(A.findCookieHealthy([minor, skip], 1), []);
});

test('a routing error is reported but never thrown (the check keeps its own exit code)', async () => {
  const r = fakeRouter();
  r.routeAlert = async () => { throw new Error('LINEAR_API_KEY not set'); };
  const out = await A.routeCookieAlerts([layer2('nytimes', NOW - 86400)], 1, r);
  assert.deepEqual(out.routed, []);
  assert.match(out.errors[0], /nytimes: LINEAR_API_KEY not set/);
});

test('check-cookie-health.js routes the card before it exits non-zero, and the workflow can file and persist it', () => {
  const js = fs.readFileSync(path.join(ROOT, 'scripts/check-cookie-health.js'), 'utf8');
  const route = js.indexOf('routeCookieAlerts(results, AUTH_ERROR_DAYS)');
  const exit = js.indexOf('process.exit(1);', route);
  assert.ok(route > 0 && exit > route, 'routes the card before the critical-failure exit');
  const y = fs.readFileSync(path.join(ROOT, '.github/workflows/check-cookie-health.yml'), 'utf8');
  assert.match(y, /LINEAR_API_KEY: \$\{\{ secrets\.LINEAR_API_KEY \}\}/);
  assert.match(y, /npm ci/);
  assert.match(y, /git add data\/audit\/alert-ledger\.json/);
});

test('missing cookies (authDays null) neither file a card nor resolve an open one', async () => {
  const r = fakeRouter();
  const missing = [{ name: 'nytimes', layer: 2, status: 'warn', authDays: null, isCritical: true }];
  const out = await A.routeCookieAlerts(missing, 1, r);
  assert.deepEqual(out.routed, []);
  assert.deepEqual(r.resolved, []);
});

test('routeAlert returning ok:false is an error, not a routed card', async () => {
  const r = fakeRouter();
  r.routeAlert = async () => ({ ok: false, error: 'linear 500' });
  const out = await A.routeCookieAlerts([layer2('nytimes', NOW - 86400)], 1, r);
  assert.deepEqual(out.routed, []);
  assert.match(out.errors[0], /nytimes: linear 500/);
});

// Ship-check review of BRO-5628: a no-cookie outlet failing live is not a
// cookie card, and a run with only a healthy expiry read (live check off)
// must not close a live-access card, which has its own key.
test('no-cookie outlets file no card; expiry health never resolves a live-access card', async () => {
  const nypost = { name: 'nytimes', layer: 3, status: 'fail', message: 'x', isCritical: true, noCookiesRequired: true };
  assert.deepEqual(A.findCookieFailures([nypost], 1), []);
  const r = fakeRouter();
  await A.routeCookieAlerts([{ name: 'thestage', layer: 3, status: 'fail', message: 'logged out', isCritical: true }], 1, r);
  assert.equal(r.routed[0].conditionKey, A.conditionKeyFor('thestage', true));
  assert.notEqual(A.conditionKeyFor('thestage', true), A.conditionKeyFor('thestage'));
  const r2 = fakeRouter();
  await A.routeCookieAlerts([layer2('thestage', NOW + 40 * 86400)], 1, r2);
  assert.deepEqual(r2.resolved.map(([k]) => k), [A.conditionKeyFor('thestage')]);
  const r3 = fakeRouter();
  await A.routeCookieAlerts([{ name: 'thestage', layer: 3, status: 'pass', message: 'ok', isCritical: true }], 1, r3);
  assert.deepEqual(r3.resolved.map(([k]) => k), [A.conditionKeyFor('thestage', true), 'cookie-health:needs-person:thestage']);
});

// BRO-7757: replay of every card this class ever filed, as the checks that ran saw it, through the REAL alert router with
// its own ledger file and clock. Only the Linear calls are stubbed.
const { CRITICAL_OUTLETS, unverifiableLiveResult, checkLiveAccessBrowser } = require('../check-cookie-health.js');
const H = 3600e3;
function realRouter({ cards, linearDown }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cookie-replay-'));
  const env = { ALERT_LEDGER_PATH: path.join(dir, 'l.json'), ALERT_DIGEST_QUEUE_PATH: path.join(dir, 'q.json'), ALERT_ATTEMPTS_LOG_PATH: path.join(dir, 'a.jsonl') };
  fs.writeFileSync(env.ALERT_LEDGER_PATH, JSON.stringify({ conditions: {} }));
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]])); Object.assign(process.env, env);
  const stub = (m, over) => { const id = require.resolve(m); const real = require(m); const was = require.cache[id]; require.cache[id] = { id, filename: id, loaded: true, exports: over(real) }; return () => { require.cache[id] = was; }; };
  const undo = [
    stub('./linear-client.js', () => ({ TEAM_KEY: 'BRO', graphql: async () => { throw new Error('no network in tests'); }, searchIssues: async () => null, listOpenIssues: async () => [], getIssue: async (id) => ({ identifier: id, state: { type: 'unstarted' } }) })),
    stub('./linear-issue-create.js', (real) => ({ isUsageLimitExceeded: real.isUsageLimitExceeded, createLinearIssue: async (o) => { if (linearDown) throw new Error('Linear is down'); cards.push(o.title); return { issue: { id: 'u', identifier: `BRO-${cards.length}`, title: o.title }, mode: 'park', stateName: 'Backlog' }; } })),
  ];
  const id = require.resolve('./owner-alert-router.js'); const was = require.cache[id]; delete require.cache[id];
  const router = require(id);
  return { router, close() { undo.forEach((f) => f()); if (was) require.cache[id] = was; else delete require.cache[id]; for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } fs.rmSync(dir, { recursive: true }); } };
}
async function replay(steps, { linearDown = false } = {}) {
  const cards = []; const reds = []; const states = [];
  const { router, close } = realRouter({ cards, linearDown });
  mock.timers.enable({ apis: ['Date'] });
  try {
    for (const [at, results] of steps) {
      mock.timers.setTime(Date.parse(at));
      const out = await A.routeCookieAlerts(results, 1, { log: { error() {} }, routeAlert: router.routeAlert, resolveCondition: router.resolveCondition });
      states.push(['waiting', 'tracked', 'routed'].filter((k) => out[k].length).join());
      reds.push(A.redFailures(results.filter(r => r.status === 'fail' && r.isCritical), [...out.waiting, ...out.tracked], 1).length);
    }
  } finally { mock.timers.reset(); close(); }
  return { cards, reds, states };
}
const expiry = (name, authDays) => ({ name, layer: 2, status: authDays < 1 ? 'fail' : 'pass', authDays, isCritical: true, loginOnly: true, message: '' });
const loggedOut = (name) => ({ name, layer: 3, status: 'fail', isCritical: true, message: 'Logged out: registration gate served with cookies' });
const liveOk = (name) => ({ name, layer: 3, status: 'pass', isCritical: true, message: 'OK logged-in' });

test('replay: 9 of the 10 cards were nothing to act on and file nothing now; the real one files at once', async () => {
  const unverified = (n) => unverifiableLiveResult(n, CRITICAL_OUTLETS[n]);
  const wsj = await checkLiveAccessBrowser('wsj', CRITICAL_OUTLETS.wsj, { available: false });
  const quiet = {
    'BRO-6655 nytimes expired, back 27 minutes later': [['2026-10-30T19:09:51Z', [expiry('nytimes', -1)]], ['2026-10-30T19:36:57Z', [expiry('nytimes', 364)]]],
    'BRO-7599 wapo 0.4d left': [['2026-11-16T14:21:20Z', [expiry('wapo', 0.4)]]],
    'BRO-7717 nytimes': [['2026-11-17T22:00:28Z', [expiry('nytimes', 363.7), unverified('nytimes')]]],
    'BRO-7718 wapo': [['2026-11-17T22:00:31Z', [expiry('wapo', 388), unverified('wapo')]]],
    'BRO-7719 ft': [['2026-11-17T22:00:35Z', [expiry('ft', 63.2), unverified('ft')]]],
    'BRO-7908 thestage logged out, back the next check': [['2026-11-20T21:46:20Z', [loggedOut('thestage')]], ['2026-11-21T03:06:00Z', [liveOk('thestage')]]],
    'BRO-8270 wsj': [['2026-11-24T23:23:54Z', [expiry('wsj', 20), wsj]]],
    'BRO-8390 thetimes 0.9d left, five checks': ['2026-11-27T05:31:20Z', '2026-11-27T11:35:00Z', '2026-11-27T18:02:00Z', '2026-11-27T22:37:55Z', '2026-11-28T00:08:45Z'].map((t, i) => [t, [expiry('thetimes', 0.9 - i * 0.15)]]),
    'BRO-9232 thestage logged out, back the next check': [['2026-12-12T06:59:57Z', [loggedOut('thestage')]], ['2026-12-13T03:04:00Z', [liveOk('thestage')]]],
  };
  for (const [name, steps] of Object.entries(quiet)) {
    const { cards, reds } = await replay(steps);
    assert.deepEqual(cards, [], name);
    assert.ok(reds.every(n => n === 0), `${name}: no red run, so no email`);
  }
  // BRO-9849: The Stage asked for a profile form. No renewal clears that.
  const real = await replay([['2026-12-24T02:54:28Z', [{ ...loggedOut('thestage'), needsPerson: true, message: 'Saved login is sent to an account page' }]]]);
  assert.equal(real.cards.length, 1);
  assert.match(real.cards[0], /login needs a person/);
  assert.deepEqual(real.reds, [1]);
});

test('a login the Mac does not bring back still files, on the next daily check, and an outlet nothing renews files at once', async () => {
  const dead = (h) => [new Date(Date.parse('2026-10-27T14:00:00Z') + h * H).toISOString(), [expiry('nytimes', -1)]];
  const { cards, reds, states } = await replay([dead(0), dead(6), dead(24), dead(48), dead(72), dead(96), dead(120), dead(144)]);
  assert.equal(cards.length, 1);
  assert.deepEqual(reds, [0, 0, 1, 0, 0, 0, 0, 0], 'red once when the card is filed, not every day after');
  assert.deepEqual(states, ['waiting', 'waiting', 'routed', 'tracked', 'tracked', 'tracked', 'tracked', 'tracked'], 'an open card is never reported as still waiting');
  assert.equal((await replay([['2026-11-24T23:23:54Z', [expiry('wsj', -1)]]])).cards.length, 1);
  // Mail+ has a Mac entry but no automatic login, so nothing renews it.
  assert.equal(A.renewsItself('mailplus'), false);
});

test('a filing that fails stays red, and a site question files at once even right after a held logged-out alert', async () => {
  const dead = (h) => [new Date(Date.parse('2026-10-27T14:00:00Z') + h * H).toISOString(), [expiry('nytimes', -1)]];
  assert.deepEqual((await replay([dead(0), dead(24), dead(48)], { linearDown: true })).reds, [0, 1, 1]);
  const { cards, reds } = await replay([['2026-12-23T14:00:00Z', [loggedOut('thestage')]], ['2026-12-24T02:54:28Z', [{ ...loggedOut('thestage'), needsPerson: true }]]]);
  assert.equal(cards.length, 1); assert.match(cards[0], /needs a person/); assert.deepEqual(reds, [0, 1]);
  const r = fakeRouter(); await A.routeCookieAlerts([liveOk('thestage')], 1, r);
  assert.ok(r.resolved.some(([k]) => k === 'cookie-health:needs-person:thestage'));
});

test('a short cookie bundle stays red even while the login itself is waiting', () => {
  const r = { ...expiry('thestage', -1), loginOnly: false };
  assert.equal(A.redFailures([r], ['thestage'], 1).length, 1);
});

test('the check runs daily, so a held alert files a day later, not at the next Tuesday or Friday', () => {
  const y = fs.readFileSync(path.join(ROOT, '.github/workflows/check-cookie-health.yml'), 'utf8');
  assert.match(y, /- cron: '\d+ \d+ \* \* \*'/);
});
