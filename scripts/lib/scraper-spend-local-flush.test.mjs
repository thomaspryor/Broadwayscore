// BRO-8511: Mac launchd jobs' scraper-spend ledger rows must reach origin, or
// the daily billing reconciliation reads their spend as unattributed
// ("ledger explains only N% of billed", 5 cards 2026-11..12).
// Run: node --test scripts/lib/scraper-spend-local-flush.test.mjs
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const F = require('./scraper-spend-local-flush.js');
const HERE = path.dirname(fileURLToPath(import.meta.url));

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const REL = F.LEDGER_REL;
const NOW = new Date('2026-12-12T10:00:00Z'); // window starts 2026-12-10T00:00Z
const row = (ts, script = 'gap-recovery-driver.js', credits = 1) =>
  JSON.stringify({ ts, provider: 'scrapingbee', script, workflow: null, credits });

const roots = [];
after(() => { for (const r of roots) fs.rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

function setup(originText) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-flush-'));
  roots.push(root);
  const bare = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', bare);
  const seed = path.join(root, 'seed');
  git(root, 'clone', '-q', bare, seed);
  git(seed, 'config', 'user.email', 't@t'); git(seed, 'config', 'user.name', 't');
  git(seed, 'config', 'core.hooksPath', '/dev/null');
  fs.mkdirSync(path.join(seed, 'data/audit'), { recursive: true });
  fs.writeFileSync(path.join(seed, REL), originText);
  git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'init'); git(seed, 'push', '-q', 'origin', 'main');
  const work = path.join(root, 'work');
  git(root, 'clone', '-q', bare, work);
  git(work, 'config', 'user.email', 't@t'); git(work, 'config', 'user.name', 't');
  git(work, 'config', 'core.hooksPath', '/dev/null');
  return { bare, work };
}

test('recentLocalText keeps whole JSON rows inside the retained window only', () => {
  const old = row('2026-12-09T23:59:59.000Z');
  const inWin = row('2026-12-10T00:00:00.000Z');
  const t = F.recentLocalText(`${old}\n${inWin}\nnot json\n{"ts":"2026-12-12T09:00:00Z","torn`, NOW);
  assert.equal(t, `${inWin}\n`);
  assert.equal(F.windowStart(NOW), '2026-12-10T00:00:00.000Z');
});

test('flush publishes the Mac rows origin lacks, append-only, once; working tree untouched', () => {
  const ci = row('2026-12-11T01:00:00.000Z', 'opening-night-poller.js', 5);
  const ciOld = row('2026-12-01T01:00:00.000Z', 'gather-reviews.js', 5);
  const { bare, work } = setup(`${ciOld}\n${ci}\n`);
  const mac1 = row('2026-12-11T17:37:11.821Z');
  const mac2 = row('2026-12-12T09:00:00.000Z');
  const macTooOld = row('2026-12-05T00:00:00.000Z');
  // The working tree holds origin's rows (in any order) plus the Mac's own.
  const local = `${ci}\n${mac1}\n${macTooOld}\n${ciOld}\n${mac2}\n`;
  fs.writeFileSync(path.join(work, REL), local);
  const head = git(work, 'rev-parse', 'HEAD').trim();

  const r = F.flush({ repoDir: work, now: () => NOW });
  assert.equal(r.pushed, true);
  assert.equal(r.added, 2);
  assert.equal(git(bare, 'show', `main:${REL}`), `${ciOld}\n${ci}\n${mac1}\n${mac2}\n`,
    'origin order kept, new rows appended, nothing re-sorted, out-of-window row not resurrected');
  assert.equal(git(work, 'rev-parse', 'HEAD').trim(), head, 'HEAD did not move');
  assert.equal(fs.readFileSync(path.join(work, REL), 'utf8'), local, 'working tree untouched');

  const again = F.flush({ repoDir: work, now: () => NOW });
  assert.equal(again.pushed, false);
  assert.equal(again.upToDate, true);
  assert.equal(git(bare, 'rev-list', '--count', 'main').trim(), '2', 'rerun makes no commit');
});

test('flush is a no-op when the working tree has no recent rows', () => {
  const ci = row('2026-12-11T01:00:00.000Z', 'opening-night-poller.js', 5);
  const { bare, work } = setup(`${ci}\n`);
  const r = F.flush({ repoDir: work, now: () => new Date('2026-12-20T00:00:00Z') });
  assert.equal(r.pushed, false);
  assert.equal(git(bare, 'rev-list', '--count', 'main').trim(), '1');
});

test('a row CI removed from origin is not resurrected (HEAD-relative delta)', () => {
  const bad = row('2026-12-11T02:00:00.000Z', 'opening-night-poller.js', 999);
  const good = row('2026-12-11T03:00:00.000Z', 'opening-night-poller.js', 5);
  const { bare, work } = setup(`${bad}\n${good}\n`);
  // CI deletes the bad row on origin; the Mac checkout still has it in HEAD and the working tree.
  const ci = path.join(path.dirname(work), 'ci');
  git(path.dirname(work), 'clone', '-q', bare, ci);
  git(ci, 'config', 'user.email', 't@t'); git(ci, 'config', 'user.name', 't'); git(ci, 'config', 'core.hooksPath', '/dev/null');
  fs.writeFileSync(path.join(ci, REL), `${good}\n`);
  git(ci, 'commit', '-q', '-am', 'drop bad row'); git(ci, 'push', '-q', 'origin', 'main');
  const mac = row('2026-12-12T09:00:00.000Z');
  fs.writeFileSync(path.join(work, REL), `${bad}\n${good}\n${mac}\n`);
  const r = F.flush({ repoDir: work, now: () => NOW });
  assert.equal(r.pushed, true);
  assert.equal(r.added, 1);
  assert.equal(git(bare, 'show', `main:${REL}`), `${good}\n${mac}\n`);
});

test('a non-ENOENT read failure is thrown, not reported as nothing to publish', () => {
  const { work } = setup(`${row('2026-12-11T01:00:00.000Z')}\n`);
  fs.rmSync(path.join(work, REL));
  fs.mkdirSync(path.join(work, REL)); // EISDIR
  assert.throws(() => F.flush({ repoDir: work, now: () => NOW }), /EISDIR/);
});

test('sync-audit-checkout.sh runs the flush on every checkout-sync tick (EXIT trap)', () => {
  const sh = fs.readFileSync(path.join(HERE, 'sync-audit-checkout.sh'), 'utf8');
  const fn = sh.match(/run_scraper_spend_flush\(\) \{[\s\S]*?\n\}/);
  assert.ok(fn, 'run_scraper_spend_flush() is defined');
  assert.match(fn[0], /\[ "\$TAG" = checkout-sync \]/, 'checkout-sync tick only');
  assert.match(fn[0], /node scripts\/lib\/scraper-spend-local-flush\.js flush/);
  const trap = sh.split('\n').find((l) => /^trap '.*' EXIT$/.test(l));
  assert.ok(trap && /run_scraper_spend_flush/.test(trap), 'the EXIT trap calls run_scraper_spend_flush');
});
