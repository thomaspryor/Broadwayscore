// BRO-10486: from 2027-01-12 Google bills Gemini 4 input 1.25x for a cache write unless the request opts out. Ours are
// one-shot requests that never read that cache, so every sender that can carry a Gemini 4 pin must opt out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { gemini4CacheOff } = require('../../scripts/lib/llm-batch.js');
const models = require('../../scripts/lib/models.js');

test('Gemini 4 opts out; other models are sent nothing (3.x has no such charge)', () => {
  assert.deepEqual(gemini4CacheOff('gemini-4-neon'), { cacheControl: { mode: 'OFF' } });
  assert.deepEqual(gemini4CacheOff('gemini-3.5-flash-lite'), {});
  assert.deepEqual(gemini4CacheOff(undefined), {});
  const body = require('../../scripts/gemini/review.js').buildRequest('x', { model: 'gemini-4-neon' });
  assert.deepEqual(body.cacheControl, { mode: 'OFF' });
});

test('every file that sends to Gemini and names a Gemini 4 model or pin opts out', () => {
  const pins = Object.entries(models).filter(([, v]) => /^gemini-4/.test(String(v))).map(([k]) => k);
  assert.ok(pins.length, 'no Gemini 4 pin left: this test can go');
  const names = new RegExp(`gemini-4|\\b(${pins.join('|')})\\b`);
  const files = execFileSync('git', ['ls-files', '--', 'scripts', 'src', '.claude', '.github', 'supabase'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 1e8 }).split('\n')
    .filter((f) => /\.(js|mjs|cjs|ts|tsx|md|sh|yml)$/.test(f) && !/\.test\./.test(f));
  const senders = files.filter((f) => {
    let s = '';
    try { s = fs.readFileSync(path.join(ROOT, f), 'utf8'); } catch { return false; }
    return /generativelanguage\.googleapis\.com/.test(s) && names.test(s);
  });
  // Reads the model's info page (GET), generates nothing / prices usage, sends nothing.
  const NOT_SENDERS = ['scripts/check-model-health.js', 'scripts/lib/gemini-usage-ledger.js', 'scripts/lib/llm-batch.js', 'scripts/lib/models.js'];
  const open = senders.filter((f) => !NOT_SENDERS.includes(f) && !/gemini4CacheOff\(|cacheControl: *\{ *mode: *"OFF" *\}/.test(fs.readFileSync(path.join(ROOT, f), 'utf8')));
  assert.ok(senders.includes('scripts/gemini/review.js') && senders.includes('.claude/commands/plan-review.md'), `found: ${senders.join(', ')}`);
  assert.deepEqual(open, [], 'these would pay the Jan 12 cache-write price for nothing');
});
