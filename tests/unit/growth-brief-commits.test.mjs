import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { recentCommitsFromApi } = require('../../scripts/lib/growth-brief-commits.js');
const win = { start: '2026-11-23', end: '2026-11-29' };

test('API fallback maps commits and drops bots', async () => {
  process.env.GITHUB_TOKEN = 't'; process.env.GITHUB_REPOSITORY = 'o/r';
  const real = globalThis.fetch; let url;
  globalThis.fetch = async (u) => { url = u; return { ok: true, json: async () => [
    { commit: { author: { name: 'A Dev', date: '2026-11-25T10:00:00Z' }, message: 'seo: fix sitemap\n\nbody' } },
    { commit: { author: { name: 'github-actions[bot]', date: '2026-11-25T11:00:00Z' }, message: 'data: update' } },
  ] }; };
  try {
    const out = await recentCommitsFromApi(win);
    assert.deepEqual(out, [{ date: '2026-11-25', author: 'A Dev', subject: 'seo: fix sitemap' }]);
    assert.match(url, /repos\/o\/r\/commits\?since=2026-11-23T00:00:00Z&until=2026-11-30T00:00:00Z/);
  } finally { globalThis.fetch = real; }
});

test('API fallback returns [] without a token or on HTTP error', async () => {
  const real = globalThis.fetch;
  delete process.env.GITHUB_TOKEN;
  assert.deepEqual(await recentCommitsFromApi(win), []);
  process.env.GITHUB_TOKEN = 't'; process.env.GITHUB_REPOSITORY = 'o/r';
  globalThis.fetch = async () => ({ ok: false });
  try { assert.deepEqual(await recentCommitsFromApi(win), []); } finally { globalThis.fetch = real; }
});
