// BRO-8898 class guard: every web.archive.org request in the gap pipeline goes through the shared archive limiter.
// Capture listings (fetch-archive-fallback) and snapshot reads (gap-strategies archive) used plain fetch(), so the
// 16-shard sweep sent them unpaced beside the paced lookups and web.archive.org kept refusing this Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

test('no plain fetch() in the archive fetch paths', () => {
  for (const f of ['fetch-archive-fallback.js', 'gap-strategies.js']) {
    const src = fs.readFileSync(path.join(here, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n');
    assert.doesNotMatch(src, /(?<![\w.])fetch\(/, `${f} calls fetch() directly; use archiveFetch / rateLimitedFetch`);
  }
});

test('during a shared Wayback backoff, capture listing and snapshot reads make no request and report non-evidence', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-fetch-limited-'));
  const prev = { dir: process.env.ARCHIVE_RATE_DIR, fetch: globalThis.fetch };
  process.env.ARCHIVE_RATE_DIR = dir;
  fs.writeFileSync(path.join(dir, 'web.archive.org.json'), JSON.stringify({ nextSlotMs: Date.now() + 3600e3, backoffUntilMs: Date.now() + 3600e3, backoffMs: 900000 }));
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, status: 200, text: async () => '[]' }; };
  try {
    const FAF = require('./fetch-archive-fallback.js');
    let err = null;
    const list = await FAF.listCaptureTimestamps('https://www.example.com/review', { onError: (e) => { err = e; } });
    assert.deepEqual(list, []);
    assert.ok(err && err.rateLimited, `expected a rate_limited error, got ${err && err.message}`);
    const S = require('./gap-strategies.js');
    const r = await S.archive({ url: 'https://www.example.com/review' });
    assert.equal(r.outcome, 'non_evidence', 'a paused archive is never "no capture"');
    assert.equal(calls, 0, 'no request reached the network during the backoff');
  } finally {
    globalThis.fetch = prev.fetch;
    if (prev.dir === undefined) delete process.env.ARCHIVE_RATE_DIR; else process.env.ARCHIVE_RATE_DIR = prev.dir;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
