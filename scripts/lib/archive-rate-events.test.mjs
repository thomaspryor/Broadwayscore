// BRO-8898: every archive refusal is on record (the shared state kept only the current backoff, so how often
// web.archive.org refused this Mac during the sweep was unmeasurable).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const L = require('./archive-rate-limiter.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'archive-rate-events-'));
const events = (dir) => fs.readFileSync(path.join(dir, L.EVENTS_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('a refused connect and a 503 each append an event with host, reason and whether a backoff started', async () => {
  const dir = tmp();
  let t = 1_000_000;
  const now = () => t;
  const refused = async () => { const e = new TypeError('fetch failed'); e.cause = { code: 'ECONNREFUSED' }; throw e; };
  await assert.rejects(L.rateLimitedFetch('https://web.archive.org/cdx/search/cdx?url=a.com', {}, { fetchImpl: refused, dir, now, sleep: async () => {} }), (e) => e.rateLimited);
  t += 1000; // still inside the 60s backoff: absorbed, not a new start
  await assert.rejects(L.reportFailure(L.WAYBACK, { dir, now, reason: 'ECONNREFUSED' }).then(() => { throw Object.assign(new Error('x'), { rateLimited: true }); }), (e) => e.rateLimited);
  t += 120_000; // past it: a 503 on an exact lookup starts a doubled backoff
  await assert.rejects(L.rateLimitedFetch('https://web.archive.org/cdx/search/cdx?url=b.com', {}, { fetchImpl: async () => ({ status: 503 }), dir, now, sleep: async () => {} }), (e) => e.rateLimited);
  const ev = events(dir);
  assert.equal(ev.length, 3);
  assert.deepEqual(ev.map((e) => [e.host, e.reason, e.started, e.backoffMs]), [
    ['web.archive.org', 'ECONNREFUSED', true, 60000],
    ['web.archive.org', 'ECONNREFUSED', false, 60000],
    ['web.archive.org', 'HTTP 503', true, 120000],
  ]);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a prefix-scan 503 (per-query overload) is not a refusal event', async () => {
  const dir = tmp();
  const r = await L.rateLimitedFetch('https://web.archive.org/cdx/search/cdx?url=a.com/x&matchType=prefix', {}, { fetchImpl: async () => ({ status: 503 }), dir, sleep: async () => {} });
  assert.equal(r.status, 503);
  assert.equal(fs.existsSync(path.join(dir, L.EVENTS_FILE)), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the default shared Wayback pace stays at or below 10 requests a minute (20/min kept this Mac refused)', () => {
  assert.ok(L.gapMsFor(L.WAYBACK, {}) >= 6000, `gap ${L.gapMsFor(L.WAYBACK, {})}ms`);
});

test('an unwritable event log never fails the request path', async () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, L.EVENTS_FILE)); // a directory where the file should be: append throws
  const b = await L.reportFailure(L.WAYBACK, { dir, reason: 'HTTP 429' });
  assert.equal(b.backoffMs, 60000);
  fs.rmSync(dir, { recursive: true, force: true });
});
