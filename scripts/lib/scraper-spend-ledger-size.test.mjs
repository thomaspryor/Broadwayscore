// BRO-10088: data/audit/scraper-spend-ledger.jsonl reached 88MB on 2026-12-27.
// GitHub rejects any push carrying a 100MiB file, so every path that writes or
// merges the ledger must stay under one byte cap.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const LEDGER = 'data/audit/scraper-spend-ledger.jsonl';
const GITHUB_REJECT = 100 * 1024 * 1024;
const { trimLedgerLines, ledgerBytes, MAX_LEDGER_BYTES, HARD_MAX_LEDGER_LINES } = require('./spend-ledger-trim');
const { mergerFor, apiFallbackMergerFor } = require('./reconcile-merged-json');

const NOW = Date.now();
const row = (i, extra = {}) => ({ ts: new Date(NOW - i * 1000).toISOString(), provider: 'scrapingdog', script: 'gather-reviews.js', n: i, ...extra });
// Rows this fat hit the byte cap at ~7,600 rows, far below any line limit.
const fat = (i) => row(i, { pad: 'x'.repeat(10000) });
const sizeOf = (entries) => ledgerBytes(entries.map((e) => JSON.stringify(e)));

test('the byte cap leaves real headroom below GitHub\'s 100MiB rejection', () => {
  // Merges that git itself does (merge=union) are uncapped until the next
  // write; the worst seen before this fix added 18%.
  assert.ok(MAX_LEDGER_BYTES * 1.25 < GITHUB_REJECT, `${MAX_LEDGER_BYTES}`);
});

test('the trim caps bytes, not only rows, and keeps the newest', () => {
  const lines = [3, 0, 2, 1].map((i) => JSON.stringify(row(i)));
  const two = ledgerBytes([JSON.stringify(row(0)), JSON.stringify(row(1))]);
  const kept = trimLedgerLines(lines, 45000, new Date(NOW), HARD_MAX_LEDGER_LINES, two);
  assert.deepEqual(kept.map((l) => JSON.parse(l).n), [1, 0]);
  assert.equal(trimLedgerLines(lines), lines, 'untouched under both limits');
});

test('150,000 rows at the 2026-12 row size stay under the cap', () => {
  const lines = Array.from({ length: 160000 }, (_, i) => JSON.stringify(row(i % 80000, { pad: 'x'.repeat(420), i })));
  assert.ok(ledgerBytes(lines) > MAX_LEDGER_BYTES);
  assert.ok(ledgerBytes(trimLedgerLines(lines)) <= MAX_LEDGER_BYTES);
});

test('both push-path mergers cap the merged ledger and keep our fresh rows', () => {
  const remote = Array.from({ length: 7400 }, (_, i) => fat(i + 1000));
  const ours = [...remote.slice(0, 7000), ...Array.from({ length: 400 }, (_, i) => fat(i))];
  for (const m of [mergerFor(LEDGER), apiFallbackMergerFor(LEDGER)]) {
    assert.ok(m, 'registered');
    assert.ok(m.merge.length < 3, 'two-way merger: a third parameter would receive the merge base');
    const { merged, stats } = m.merge(ours, remote);
    assert.ok(sizeOf(merged) <= MAX_LEDGER_BYTES, `${sizeOf(merged)}`);
    assert.ok(stats.trimmed > 0);
    const kept = new Set(merged.map((e) => e.n));
    for (let i = 0; i < 400; i++) assert.ok(kept.has(i), `our row ${i} survives`);
    const again = m.merge(merged, remote).merged;
    assert.equal(again.length, merged.length, 'merging again does not regrow it');
  }
});

test('sibling usage ledgers keep the plain union', () => {
  for (const f of ['data/audit/gemini-usage-ledger.jsonl', 'data/audit/llm-session-usage.jsonl']) {
    const ours = Array.from({ length: 4000 }, (_, i) => fat(i));
    const remote = Array.from({ length: 4000 }, (_, i) => fat(i + 4000));
    assert.equal(apiFallbackMergerFor(f).merge(ours, remote).merged.length, 8000, f);
  }
});

test('the API-fallback merge CLI writes a capped file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spend-ledger-size-'));
  try {
    const write = (name, entries) => { const p = path.join(dir, name); fs.writeFileSync(p, entries.map((e) => JSON.stringify(e)).join('\n') + '\n'); return p; };
    const ours = write('ours', Array.from({ length: 7000 }, (_, i) => fat(i)));
    const remote = write('remote', Array.from({ length: 7000 }, (_, i) => fat(i + 3500)));
    const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts/lib/push-via-git-api-merge.js'), LEDGER, ours, remote], { encoding: 'buffer', maxBuffer: 200 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    assert.ok(out.length > MAX_LEDGER_BYTES * 0.9 && out.length <= MAX_LEDGER_BYTES, `${out.length}`);
    assert.equal(JSON.parse(out.toString('utf8').trimEnd().split('\n').pop()).n, 0, 'newest row kept, every line parses');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// BRO-9632: the raw-text twin exists only to be faster, so its output must be
// what the parsed merger writes, byte for byte.
test('the raw-text merge equals the parsed merge, and refuses a torn line', () => {
  const entry = apiFallbackMergerFor(LEDGER);
  assert.equal(typeof entry.mergeText, 'function', 'the API fallback uses the fast path');
  const text = (rows) => rows.map((e) => JSON.stringify(e)).join('\n') + (rows.length ? '\n' : '');
  const range = (from, n, f = row) => Array.from({ length: n }, (_, i) => f(from + i));
  const cases = {
    plain: [range(0, 50), range(20, 60)],
    'remote repeats a row': [range(0, 3), [...range(5, 3), row(5)]],
    'ours empty': [[], range(0, 5)],
    'remote empty': [range(0, 5), []],
    'over the byte cap': [range(0, 7000, fat), range(3500, 7000, fat)],
  };
  for (const [name, [ours, remote]] of Object.entries(cases)) {
    const parsed = entry.merge(ours, remote);
    const raw = entry.mergeText(text(ours), text(remote));
    assert.ok(raw.merged === text(parsed.merged), name);
    assert.deepEqual(raw.stats, parsed.stats, name);
  }
  assert.throws(() => entry.mergeText('{"ts":"2026', text([row(1)])));
  assert.throws(() => entry.mergeText(text([row(1)]), '{"ts":"2026'));
});

test('the Mac flush stays under the cap and does not publish rows the cap drops', () => {
  const { mergeForOrigin } = require('./scraper-spend-local-flush');
  const text = (ns) => ns.map((n) => JSON.stringify(row(n))).join('\n') + '\n';
  const cap = Buffer.byteLength(text([1, 2, 3]));
  const newer = mergeForOrigin(text([1, 2, 3]), text([0]), new Date(NOW), '', cap);
  assert.equal(newer.added, 1);
  assert.ok(Buffer.byteLength(newer.text) <= cap);
  assert.ok(newer.text.includes('"n":0'));
  const older = mergeForOrigin(text([1, 2, 3]), text([9]), new Date(NOW), '', cap);
  assert.deepEqual(older, { text: text([1, 2, 3]), added: 0 });
});

test('a committed row drops only what carries no information', () => {
  const { compactLedgerRecord } = require('./provider-telemetry');
  const healthy = { consecutive_failures: 0, opened_at: null, threshold: 5, cooldown_ms: 600000, probe: false };
  const base = { ts: 't', success: true, fallback_from: null, showId: null, elapsed_ms: null, purpose: null, category: null };
  assert.deepEqual(compactLedgerRecord({ ...base, breaker: healthy }), { ts: 't', success: true, fallback_from: null, showId: null });
  assert.equal(compactLedgerRecord({ ...base, elapsed_ms: 0 }).elapsed_ms, 0);
  for (const [success, breaker] of [[true, { ...healthy, probe: true }], [false, healthy], [false, { ...healthy, consecutive_failures: 2 }], [true, { ...healthy, opened_at: 'x' }]]) {
    assert.deepEqual(compactLedgerRecord({ ...base, success, breaker }).breaker, breaker);
  }
});

test('the ledger commit step moves to the fast push path after one lost attempt', () => {
  const src = fs.readFileSync(path.join(ROOT, '.github/actions/commit-scraper-spend-ledger/action.yml'), 'utf8');
  assert.match(src, /^\s+PUSH_API_FALLBACK_AFTER_ATTEMPTS: '1'$/m);
  // Only valid while every file the step stages can be merged by that path.
  const staged = [...src.matchAll(/^\s+git add (\S+)/gm)].map((m) => m[1]);
  assert.ok(staged.includes(LEDGER));
  for (const f of staged) assert.ok(apiFallbackMergerFor(f), `${f} needs an apiFallbackMerge registry entry`);
});
