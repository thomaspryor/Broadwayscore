import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recentCommitsFromApi, recentCommitsFromGit } = require('../../scripts/lib/growth-brief-commits.js');
const win = { start: '2026-11-23', end: '2026-11-29' };
const row = (sha, name, date, msg, type) => ({ sha, author: type ? { type } : null, commit: { author: { name, date }, message: msg } });

async function withApi(handler, fn) {
  const real = globalThis.fetch, env = { ...process.env }, warn = console.warn;
  process.env.GITHUB_TOKEN = 't'; process.env.GITHUB_REPOSITORY = 'o/r';
  console.warn = () => {};
  globalThis.fetch = handler;
  try { return await fn(); } finally { globalThis.fetch = real; console.warn = warn; process.env.GITHUB_TOKEN = env.GITHUB_TOKEN; process.env.GITHUB_REPOSITORY = env.GITHUB_REPOSITORY; if (env.GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN; }
}

test('API maps commits, drops bots (by name and by type), dedupes by sha across paths', async () => {
  const urls = [];
  const out = await withApi(async (u) => { urls.push(u); return { ok: true, json: async () => [
    row('a1', 'A Dev', '2026-11-25T10:00:00Z', 'seo: fix sitemap\n\nbody'),
    row('b1', 'github-actions[bot]', '2026-11-25T11:00:00Z', 'data: update'),
    row('c1', 'Renamed', '2026-11-26T11:00:00Z', 'dep bump', 'Bot'),
  ] }; }, () => recentCommitsFromApi(win));
  assert.deepEqual(out, [{ date: '2026-11-25', author: 'A Dev', subject: 'seo: fix sitemap' }]);
  assert.equal(urls.length, 5);
  assert.ok(urls.every((u) => /since=2026-11-23T00:00:00Z&until=2026-11-30T00:00:00Z/.test(u)));
  assert.ok(urls.some((u) => u.includes('path=data%2Fshows.json')));
});

test('API follows pagination until a short page', async () => {
  let calls = 0;
  const out = await withApi(async (u) => {
    if (!u.includes('path=src&')) return { ok: true, json: async () => [] };
    calls++;
    const page = Number(/&page=(\d+)/.exec(u)[1]);
    const n = page < 3 ? 100 : 7;
    return { ok: true, json: async () => Array.from({ length: n }, (_, i) => row(`p${page}-${i}`, 'Dev', '2026-11-24T00:00:00Z', `c${page}-${i}`)) };
  }, () => recentCommitsFromApi(win));
  assert.equal(calls, 3);
  assert.equal(out.length, 207);
});

test('API returns [] on HTTP error, thrown fetch, or missing token', async () => {
  assert.deepEqual(await withApi(async () => ({ ok: false, status: 403 }), () => recentCommitsFromApi(win)), []);
  assert.deepEqual(await withApi(async () => { throw new Error('boom'); }, () => recentCommitsFromApi(win)), []);
  const saved = process.env.GITHUB_TOKEN; delete process.env.GITHUB_TOKEN;
  const warn = console.warn; console.warn = () => {};
  try { assert.deepEqual(await recentCommitsFromApi(win), []); } finally { console.warn = warn; if (saved !== undefined) process.env.GITHUB_TOKEN = saved; }
});

test('git path reads real local history and filters bots', () => {
  const wide = { start: '2026-11-01', end: '2026-12-02' };
  const out = recentCommitsFromGit(wide);
  assert.ok(Array.isArray(out));
  for (const c of out) { assert.match(c.date, /^\d{4}-\d{2}-\d{2}$/); assert.ok(!/\[bot\]|github-actions/i.test(c.author)); }
});
