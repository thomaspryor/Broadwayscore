// BRO-9837: the watcher's runs end to end with a fake network: one alert files
// one card and one wake even when the email fails, and the answer is emailed once.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./app-health-watch.js', import.meta.url));
const { makeTmpDir } = createRequire(import.meta.url)('./lib/tmpdir-for-tests.js');
const dir = makeTmpDir(after, 'app-watch-');
const world = join(dir, 'world.json');
const statePath = join(dir, 'state.json');
const fake = join(dir, 'fake.cjs');
// Stands in for the network modules; what happened is kept in world.json.
writeFileSync(fake, `
const fs = require('fs'), path = require('path');
const root = ${JSON.stringify(fileURLToPath(new URL('.', import.meta.url)))};
const W = () => JSON.parse(fs.readFileSync(${JSON.stringify(world)}, 'utf8'));
const save = (f) => { const w = W(); f(w); fs.writeFileSync(${JSON.stringify(world)}, JSON.stringify(w)); };
const put = (rel, exports) => { const id = path.join(root, rel);
  // A stand-in may only offer what the real module exports (a made-up function hid a real break here).
  for (const k of Object.keys(exports)) if (typeof require(id)[k] !== 'function') { console.error('fake ' + rel + ' offers ' + k + ', the real module does not'); process.exit(97); }
  require.cache[id] = { id, filename: id, loaded: true, exports }; };
put('lib/posthog-query.js', { phQuery: async (q) => q.includes('last_run_crashed') ? [] : q.includes('AS prevEvent') ? W().restarts : q.includes('GROUP BY d') ? [] : [[5]] });
put('lib/linear-issue-create.js', { createLinearIssue: async (c) => { if (W().linearDown) throw new Error('Linear down'); save((w) => w.cards.push(c)); return { issue: { identifier: 'BRO-' + W().cards.length } }; } });
put('lib/linear-client.js', { listIssuesByProvenance: async () => [], getIssue: async () => ({ state: { type: W().cardState } }), listIssueComments: async (ids) => new Map(ids.map((id) => [id, [{ createdAt: '2026-12-24T00:00:00Z', body: 'INBOX-RESOLUTION: A photo screen crashed. It is fixed.' }]])) });
put('lib/board-worker-wake.js', { requestWake: async () => { save((w) => w.wakes++); return { requested: true }; } });
put('lib/owner-email-send.js', { sendOwnerEmail: async (m) => { if (W().emailDown) throw new Error('Resend down'); save((w) => w.emails.push(m.subject + ' ' + m.html)); return { id: 'x' }; } });
globalThis.fetch = async (u) => /sessions/.test(u) ? { ok: true, json: async () => ({ groups: [{ by: { 'session.status': 'crashed' }, totals: { 'sum(session)': 1 } }] }) }
  : /customerreviews/.test(u) ? { ok: true, json: async () => ({ feed: {} }) } : /lookup/.test(u) ? { ok: true, json: async () => ({ results: [] }) } : { ok: true, json: async () => [] };
`);
const set = (patch) => writeFileSync(world, JSON.stringify({ ...(existsSync(world) ? read() : { cards: [], emails: [], wakes: 0, cardState: 'unstarted' }), ...patch }));
const read = () => JSON.parse(readFileSync(world, 'utf8'));
const run = (env = {}) => spawnSync(process.execPath, ['--require', fake, script, `--state=${statePath}`], {
  encoding: 'utf8', timeout: 30000,
  env: { ...process.env, POSTHOG_PERSONAL_API_KEY: 'x', SENTRY_AUTH_TOKEN: 'x', LINEAR_API_KEY: 'x', OWNER_EMAIL: 'o@example.com', APP_WATCH_INVESTIGATE: '', ...env },
});

test('one crash: one card, one wake, one alert, one answer, through failures', () => {
  const t = Date.now() - 3600e3;
  const iso = (ms) => new Date(ms).toISOString();
  set({ restarts: [['e1', 'person-1', iso(t), '123', '1.1.3', 'tab_viewed', iso(t - 3000)]], linearDown: true });

  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(read().emails[0], /App crashed 1x/);
  assert.match(read().emails[0], /could not be started/); // honest when filing failed
  assert.doesNotMatch(r.stdout, /person-1/);

  set({ linearDown: false });
  assert.equal(run().status, 0); // files the one it owed
  assert.equal(read().cards.length, 1);
  assert.equal(read().wakes, 1);
  assert.equal(read().emails.length, 1);

  // A second crash while the email service is down: filed once, emailed on the retry.
  set({ emailDown: true, restarts: [...read().restarts, ...[2, 3, 4].map((n) => [`e${n}`, 'person-2', iso(t + n * 60e3), '123', '1.1.3', 'tab_viewed', iso(t + n * 60e3 - 3000)])] });
  r = run();
  assert.notEqual(r.status, 0);
  assert.equal(read().cards.length, 2);
  set({ emailDown: false });
  assert.equal(run().status, 0);
  assert.equal(read().cards.length, 2);
  assert.equal(read().wakes, 2);
  assert.equal(read().emails.length, 2);
  assert.match(read().emails[1], /starting on this now/);

  assert.equal(run().status, 0); // nothing new, nobody answered yet
  assert.equal(read().emails.length, 2);

  set({ cardState: 'completed' });
  assert.equal(run().status, 0);
  assert.equal(read().emails.length, 3);
  assert.match(read().emails[2], /what we found.*A photo screen crashed/s);
  assert.equal(run().status, 0);
  assert.equal(read().emails.length, 3);
  assert.equal(read().wakes, 2);
});

test('the off switch files nothing and wakes nobody', () => {
  const t = Date.now() - 1800e3;
  const before = read();
  set({ cardState: 'unstarted', restarts: [5, 6, 7].map((n) => [`e${n}`, 'p', new Date(t + n).toISOString(), '123', '1.1.3', 'tab_viewed', new Date(t).toISOString()]) });
  assert.equal(run({ APP_WATCH_INVESTIGATE: 'false' }).status, 0);
  assert.equal(read().cards.length, before.cards.length);
  assert.equal(read().wakes, before.wakes);
  assert.equal(read().emails.length, before.emails.length + 1);
});
