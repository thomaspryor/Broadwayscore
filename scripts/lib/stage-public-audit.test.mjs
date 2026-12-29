// stage-public-audit.js (BRO-9564) against a real temp repo laid out like a CI
// public checkout. Run: node --test scripts/lib/stage-public-audit.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { stagePublicAudit } = require('./stage-public-audit.js');
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-public-audit-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));

const OVERLAY = 'data/audience-reviews-lbo.json';
const LEDGER = 'data/audit/ledger.jsonl';
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const staged = (cwd) => git(cwd, 'diff', '--staged', '--name-only').split('\n').filter(Boolean);

let n = 0;
function fixture() {
  const dir = path.join(TMP, `r${n++}`);
  fs.mkdirSync(path.join(dir, 'data/audit'), { recursive: true });
  for (const f of [OVERLAY, 'package.json', 'package-lock.json', LEDGER]) fs.writeFileSync(path.join(dir, f), '{}\n');
  git(dir, 'init', '-q');
  git(dir, 'add', '-A');
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'base');
  // What checkout-core-data and `npm install <pkg>` leave behind.
  for (const f of [OVERLAY, 'package.json', 'package-lock.json']) fs.writeFileSync(path.join(dir, f), '{"changed":1}\n');
  return dir;
}

test('stages the data/audit change and leaves the overlay and package files alone', () => {
  const dir = fixture();
  fs.appendFileSync(path.join(dir, LEDGER), '{"row":1}\n');
  assert.equal(stagePublicAudit(dir), true);
  assert.deepEqual(staged(dir), [LEDGER]);
  assert.match(git(dir, 'status', '--porcelain'), /^ M data\/audience-reviews-lbo\.json$/m);
});

test('a score sidecar deleted by a URL change is staged', () => {
  const dir = fixture();
  const sidecar = 'data/llm-scores/show/review.json';
  fs.mkdirSync(path.join(dir, path.dirname(sidecar)), { recursive: true });
  fs.writeFileSync(path.join(dir, sidecar), '{}\n');
  git(dir, 'add', sidecar);
  git(dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'sidecar', '--', sidecar);
  fs.unlinkSync(path.join(dir, sidecar));
  assert.equal(stagePublicAudit(dir), true);
  assert.deepEqual(staged(dir), [sidecar]);
});

test('only by-products changed: nothing to commit', () => {
  const dir = fixture();
  assert.equal(stagePublicAudit(dir), false);
  assert.deepEqual(staged(dir), []);
});

test('a git failure throws instead of reading as "changes"', () => {
  const dir = path.join(TMP, 'not-a-repo');
  fs.mkdirSync(dir);
  assert.throws(() => stagePublicAudit(dir));
});

// With by-products no longer committed, "nothing staged" is the normal case. An
// early return there would skip the private review-texts push that follows.
test('both checkpoints stage through the helper and always reach the review-texts push', () => {
  for (const [file, fn] of [['rediscover-review-urls.js', 'gitCheckpoint'], ['verify-existing-reviews.js', 'checkpoint']]) {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', file), 'utf8');
    const start = src.indexOf(`function ${fn}(message) {`);
    assert.ok(start >= 0, `${file}: ${fn}() not found`);
    const body = src.slice(start, src.indexOf('\n}\n', start));
    const stageAt = body.indexOf('stagePublicAudit()');
    const pushAt = body.indexOf('pushReviewTextsCheckpoint(message)');
    assert.ok(stageAt > 0 && pushAt > stageAt, `${file}: stage, then review-texts push`);
    assert.doesNotMatch(body.slice(stageAt, pushAt), /\breturn\b/, `${file}: early return skips the review-texts push`);
  }
});

// `npm install <pkg>` without --no-save rewrites the tracked package files.
test('no workflow installs a named package into the tracked package.json', () => {
  const root = path.join(REPO_ROOT, '.github');
  const hits = [];
  for (const rel of fs.readdirSync(root, { recursive: true })) {
    if (!/\.ya?ml$/.test(rel)) continue;
    fs.readFileSync(path.join(root, rel), 'utf8').split('\n').forEach((l, i) => {
      const m = l.match(/^\s*(?:-\s+)?(?:run:\s*)?npm (?:install|i|add)\s+(.*)$/);
      if (!m) return;
      const args = m[1].split(/\s+(?:#|\|\||&&|;)/)[0].split(/\s+/);
      const named = args.some((a) => /^[@\w]/.test(a));
      if (named && !args.some((a) => /^(-g|--global|--no-save)$/.test(a))) hits.push(`${rel}:${i + 1}: ${l.trim()}`);
    });
  }
  assert.deepEqual(hits, [], 'add --no-save');
});
