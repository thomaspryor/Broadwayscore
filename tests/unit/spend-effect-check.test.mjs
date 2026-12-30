// BRO-10001: the live spend ledger is trimmed to ~2-3 days, so a 72h check could only say 'pending', and it
// exited 0, which let a recheck card's VERIFY pass with nothing measured. These run the real script against a
// temp git repo whose ledger was rotated the same way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { createLedgerUnion, compare, parseLedger } = require('../../scripts/spend-effect-check.js');

const SCRIPT = fileURLToPath(new URL('../../scripts/spend-effect-check.js', import.meta.url));
const LEDGER = 'data/audit/scraper-spend-ledger.jsonl';
const H = 3600000;
const NOW = Date.parse('2026-12-20T00:00:00Z');
const LAND = NOW - 72 * H;

// Git hooks export GIT_DIR and friends; the fixtures must not touch the real repo.
const ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
Object.assign(ENV, { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' });

const row = (t) => JSON.stringify({ ts: new Date(t).toISOString(), provider: 'scrapingbee', host: 'deadline.com', fn: 'render', credits: 5 });
/** One hour's rows: two byte-identical calls (legitimate, same ms) and one more. */
const hourRows = (t) => [row(t), row(t), row(t + H / 2)];
/** Ledger as committed at `at`: the newest `keepH` hours only. */
const ledgerAt = (at, keepH = 60) => {
  const lines = [];
  for (let t = at - keepH * H; t < at; t += H) lines.push(...hourRows(t));
  return `${lines.join('\n')}\n`;
};

function repoWith(t, commitTimes, textAt = ledgerAt) {
  const dir = makeTmpDir(t, 'spend-effect-');
  const git = (args, env = {}) => execFileSync('git', args, { cwd: dir, env: { ...ENV, ...env }, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.com'], ['gc.auto', '0']]) git(['config', k, v]);
  fs.mkdirSync(path.join(dir, path.dirname(LEDGER)), { recursive: true });
  for (const at of commitTimes) {
    fs.writeFileSync(path.join(dir, LEDGER), textAt(at)); // test-data-write-guard-allow: dir is a makeTmpDir() throwaway repo
    git(['add', LEDGER]);
    const date = new Date(at).toISOString();
    git(['commit', '-q', '-m', 'ledger'], { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
  return dir;
}

function run(ledger, extra = []) {
  const args = [SCRIPT, `--since=${new Date(LAND).toISOString()}`, `--until=${new Date(NOW).toISOString()}`, '--window-hours=72', `--ledger=${ledger}`, '--json', ...extra];
  const r = spawnSync(process.execPath, args, { env: ENV, encoding: 'utf8' });
  assert.ok(r.stdout, r.stderr);
  return { status: r.status, stderr: r.stderr, result: JSON.parse(r.stdout) };
}

const everyDay = [8, 7, 6, 5, 4, 3, 2, 1, 0].map((d) => NOW - d * 24 * H);

test('older snapshots in git history make a 72h window measurable, each call counted once', (t) => {
  const { status, result, stderr } = run(path.join(repoWith(t, everyDay), LEDGER));
  assert.equal(result.verdict, 'NO CHANGE', stderr);
  assert.equal(status, 0);
  assert.equal(result.totals.beforeCalls, 72 * 3);
  assert.equal(result.totals.afterCalls, 72 * 3);
  assert.match(stderr, /Read [2-9] older ledger snapshot/);
});

test('idle with complete data is a measurement: exit 0', (t) => {
  const { status, result } = run(path.join(repoWith(t, everyDay), LEDGER), ['--hosts=nobody.example']);
  assert.equal(result.verdict, 'idle');
  assert.equal(status, 0);
});

test('no older snapshot committed: pending exits 3', (t) => {
  const { status, result, stderr } = run(path.join(repoWith(t, [NOW]), LEDGER));
  assert.equal(result.verdict, 'pending');
  assert.equal(status, 3);
  assert.doesNotMatch(stderr, /shallow-since/);
});

test('a ledger outside any git repo: pending exits 3', (t) => {
  const file = path.join(makeTmpDir(t, 'spend-effect-nogit-'), 'ledger.jsonl');
  fs.writeFileSync(file, ledgerAt(NOW));
  const { status, result } = run(file);
  assert.equal(result.verdict, 'pending');
  assert.equal(status, 3);
});

test('a hole between snapshots never counts as covered', (t) => {
  // Live starts 60h ago; the only older snapshot ended 96h ago, though it reaches past the 144h target.
  const { status, result, stderr } = run(path.join(repoWith(t, [NOW - 96 * H, NOW]), LEDGER));
  assert.equal(result.baselineComplete, false);
  assert.equal(result.verdict, 'pending');
  assert.equal(status, 3);
  assert.match(stderr, /gap cannot count as covered/);
});

test('a shallow clone stays pending and prints the command that deepens it', (t) => {
  const origin = repoWith(t, everyDay);
  const clone = path.join(makeTmpDir(t, 'spend-effect-shallow-'), 'clone');
  execFileSync('git', ['clone', '-q', '--depth=1', pathToFileURL(origin).href, clone], { env: ENV, stdio: 'pipe' });
  const first = run(path.join(clone, LEDGER));
  assert.equal(first.status, 3);
  const cmd = /git (fetch --shallow-since=2026-12-14 origin main)/.exec(first.stderr);
  assert.ok(cmd, first.stderr);
  // The printed command must really be enough.
  execFileSync('git', cmd[1].split(' '), { cwd: clone, env: ENV, stdio: 'pipe' });
  const second = run(path.join(clone, LEDGER));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.result.totals.beforeCalls, 72 * 3);
});

test('union keeps identical rows of one file and drops the overlap between files', () => {
  const u = createLedgerUnion();
  assert.equal(u.add([row(NOW), row(NOW), row(NOW + H)].join('\n')), 'added');
  assert.equal(u.add([row(NOW - H), row(NOW)].join('\n')), 'added');
  assert.equal(u.rows.length, 4);
  assert.equal(u.add(row(NOW + H)), 'no-progress');
  assert.equal(u.add(row(NOW - 2 * H)), 'hole');
  assert.equal(u.rows.length, 4);
});

test('rows outside the window are dropped but still count towards coverage', () => {
  const u = createLedgerUnion({ from: NOW - 10 * H, to: NOW - 5 * H });
  u.add(ledgerAt(NOW));
  assert.equal(u.rows.length, 5 * 3);
  assert.equal(u.coverage().from, NOW - 60 * H);
  assert.equal(u.coverage().latest, NOW - H / 2);
});

test('one old straggler row does not hide the gap behind it', (t) => {
  const straggler = `${row(LAND - 100 * H)}\n`;
  // Alone it is pending, both in the pure comparison and through the script.
  const live = straggler + ledgerAt(NOW);
  assert.equal(compare(parseLedger(live), { since: LAND, until: NOW, windowHours: 72 }).verdict, 'pending');
  const bare = run(path.join(repoWith(t, [NOW], () => live), LEDGER));
  assert.equal(bare.result.verdict, 'pending');
  assert.equal(bare.status, 3);
  // In an older snapshot it does not extend coverage either.
  const older = run(path.join(repoWith(t, [NOW - 48 * H, NOW], (at) => straggler + ledgerAt(at)), LEDGER));
  assert.equal(older.result.verdict, 'pending', older.stderr);
  assert.equal(older.status, 3);
  // With real history behind it, the gap is filled and measured.
  const filled = run(path.join(repoWith(t, everyDay, (at) => (at === NOW ? live : ledgerAt(at))), LEDGER));
  assert.equal(filled.status, 0, filled.stderr);
  assert.equal(filled.result.totals.beforeCalls, 72 * 3);
});

test('a gap inside the after window is pending too', () => {
  const lines = [...ledgerAt(NOW, 40).split('\n'), ...ledgerAt(NOW - 50 * H, 120).split('\n')];
  const r = compare(parseLedger(lines.join('\n')), { since: LAND, until: NOW, windowHours: 72 });
  assert.equal(r.verdict, 'pending');
});

test('a blob:none clone downloads the snapshots it needs; when it cannot, it says why and how to deepen', (t) => {
  const origin = repoWith(t, everyDay);
  execFileSync('git', ['config', 'uploadpack.allowFilter', 'true'], { cwd: origin, env: ENV });
  const clone = path.join(makeTmpDir(t, 'spend-effect-partial-'), 'clone');
  execFileSync('git', ['clone', '-q', '--filter=blob:none', '--depth=8', pathToFileURL(origin).href, clone], { env: ENV, stdio: 'pipe' });
  const away = `${origin}-away`;
  fs.renameSync(origin, away);
  let offline;
  try { offline = run(path.join(clone, LEDGER)); } finally { fs.renameSync(away, origin); }
  assert.equal(offline.status, 3);
  assert.match(offline.stderr, /git history is not readable here: \S/);
  assert.match(offline.stderr, /git fetch --shallow-since=2026-12-14 origin main/);
  const online = run(path.join(clone, LEDGER));
  assert.equal(online.status, 0, online.stderr);
  assert.equal(online.result.totals.beforeCalls, 72 * 3);
});
