// BRO-8902: the opening-night automation freeze is automatic and safe. Requires the real modules (CLAUDE.md rule 15).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { realNowMs } from '../helpers/clock-shift.mjs';

const require = createRequire(import.meta.url);
const f = require('../../scripts/lib/automation-freeze.js');
const store = require('../../scripts/lib/freeze-ledger-store.js');
const { makeTmpDir } = require('../../scripts/lib/tmpdir-for-tests.js');
const { defaultEmbargoAt } = require('../../scripts/lib/press-night-record.js');

const H = 3600000;
const T0 = Date.parse('2026-12-07T00:00:00Z');
const bw = (id, openingDate, extra = {}) => ({ id, category: 'broadway', openingDate, ...extra });
const emb = (s) => Date.parse(defaultEmbargoAt(s));
const wf = (file, o = {}) => ({ file, triggers: { schedule: true, workflowRun: [], dispatch: true, ...o } });

test('subscriber sync stays active during a freeze', () => {
  const result = f.planFreeze([wf('sync-followers.yml'), wf('ordinary.yml')], new Set(), undefined, { pressNight: true });
  assert.deepEqual(result.targets, ['ordinary.yml']);
  assert.deepEqual(result.skipped, [{ file: 'sync-followers.yml', why: 'never-freeze' }]);
});

test('extend while frozen keeps the later expiry and the original frozenAt', () => {
  const a = f.beginFreeze(null, { targets: ['x.yml'], expiresAtMs: T0 + 9 * H, now: T0, by: 'clock', source: 'clock', showIds: ['a'] });
  assert.equal(a.extended, false);
  const b = f.beginFreeze(a.ledger, { targets: ['y.yml'], expiresAtMs: T0 + 12 * H, now: T0 + 2 * H, by: 'clock', source: 'clock', showIds: ['b'] });
  assert.equal(b.extended, true);
  assert.equal(b.ledger.frozenAt, a.ledger.frozenAt);
  assert.equal(b.ledger.expiresAt, new Date(T0 + 12 * H).toISOString());
  assert.deepEqual(b.ledger.showIds, ['a', 'b']);
  // an earlier request never shortens it
  const c = f.beginFreeze(b.ledger, { targets: [], expiresAtMs: T0 + 5 * H, now: T0 + 3 * H });
  assert.equal(c.extended, false);
  assert.equal(c.ledger.expiresAt, b.ledger.expiresAt);
});

test('a second night does not fail with "already frozen": it extends', () => {
  const s1 = bw('a-2026', '2026-12-06');
  const s2 = bw('b-2026', '2026-12-06');
  const now = emb(s1) - 2 * H;
  const first = f.planClockFreeze({ shows: [s1], ledger: null, nowMs: now });
  assert.equal(first.action, 'freeze');
  const l1 = f.beginFreeze(null, { targets: ['x.yml'], expiresAtMs: first.expiresAtMs, now, source: 'clock' }).ledger;
  // a later show appears (embargo + 4h) while the first freeze is live
  const s3 = bw('late-2026', '2026-12-06', { embargoAt: new Date(emb(s1) + 4 * H).toISOString() });
  const second = f.planClockFreeze({ shows: [s1, s2, s3], ledger: l1, nowMs: now });
  assert.ok(['extend', 'noop'].includes(second.action), second.action);
});

test('a killed run: the partial ledger re-enables exactly what it disabled or was about to', () => {
  let l = f.beginFreeze(null, { targets: ['a.yml', 'b.yml', 'c.yml'], expiresAtMs: T0 + 8 * H, now: T0, source: 'clock' }).ledger;
  assert.deepEqual(l.pending, ['a.yml', 'b.yml', 'c.yml']);
  l = f.recordDisabled(l, 'a.yml'); // run killed here: b and c are still pending
  assert.deepEqual(f.ledgerFiles(l), ['a.yml', 'b.yml', 'c.yml']);
  const p = f.planUnfreeze(l, { now: T0 + 9 * H, auto: true });
  assert.deepEqual(p.enable, ['a.yml', 'b.yml', 'c.yml']);
  // never anything outside the ledger
  assert.ok(!p.enable.includes('human-disabled.yml'));
});

test('a disable that failed leaves pending and a released ledger leaves nothing', () => {
  let l = f.beginFreeze(null, { targets: ['a.yml', 'b.yml'], expiresAtMs: T0 + 8 * H, now: T0 }).ledger;
  l = f.recordDisabled(l, 'a.yml');
  l = f.recordFailedDisable(l, 'b.yml');
  assert.deepEqual(f.ledgerFiles(l), ['a.yml']);
  const rel = f.finishUnfreeze(l, { stillDisabled: [], now: T0 + 9 * H });
  assert.equal(rel.status, 'released');
  assert.deepEqual(f.ledgerFiles(rel), []);
  const stuck = f.finishUnfreeze(l, { stillDisabled: ['a.yml'], now: T0 + 9 * H });
  assert.equal(stuck.status, 'frozen');
  assert.deepEqual(stuck.disabled, ['a.yml']);
});

test('expiry beyond MAX_FREEZE_HOURS clamps to frozenAt + max, even across extensions', () => {
  const a = f.beginFreeze(null, { targets: [], expiresAtMs: T0 + 100 * H, now: T0 });
  assert.equal(a.clamped, true);
  assert.equal(a.ledger.expiresAt, new Date(T0 + f.MAX_FREEZE_HOURS * H).toISOString());
  const b = f.beginFreeze(a.ledger, { targets: [], expiresAtMs: T0 + 40 * H, now: T0 + 20 * H });
  assert.equal(b.ledger.expiresAt, a.ledger.expiresAt);
  assert.throws(() => f.beginFreeze(null, { targets: [], expiresAtMs: T0 - 1, now: T0 }), /future/);
});

test('auto unfreeze waits for the absolute expiry; manual does not', () => {
  const l = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + 8 * H, now: T0 }).ledger;
  l.disabled = ['a.yml']; l.pending = [];
  assert.equal(f.planUnfreeze(l, { now: T0 + 7 * H, auto: true }).reason, 'not-expired');
  assert.deepEqual(f.planUnfreeze(l, { now: T0 + 7 * H, auto: false }).enable, ['a.yml']);
  assert.equal(f.planUnfreeze(null, { now: T0, auto: true }).reason, 'not-frozen');
});

test('CRITICAL_CRONS decision: allow-list freezes only on a Broadway-only press night; reddit and the pipeline never', () => {
  const workflows = ['update-mezzanine.yml', 'update-theatr.yml', 'recover-explicit-ratings.yml', 'reddit-engagement-digest.yml', 'check-cron-health.yml', 'opening-night-new-thing.yml', 'ordinary.yml', 'other-critical.yml'].map((n) => wf(n));
  const critical = new Set(['update-mezzanine.yml', 'update-theatr.yml', 'recover-explicit-ratings.yml', 'reddit-engagement-digest.yml', 'check-cron-health.yml', 'other-critical.yml']);
  const active = new Map(workflows.map((w) => [w.file, 'active']));
  // a manual freeze (no clock) never touches a critical cron: previous behavior
  assert.deepEqual(f.planFreeze(workflows, critical, active).targets, ['ordinary.yml']);
  // the clock on a Broadway-only night freezes exactly the allow-list
  assert.deepEqual(f.planFreeze(workflows, critical, active, { pressNight: true }).targets.sort(), ['ordinary.yml', 'recover-explicit-ratings.yml', 'update-mezzanine.yml', 'update-theatr.yml']);
  // a West End night keeps them running
  assert.deepEqual(f.planFreeze(workflows, critical, active, { pressNight: true, westEndActive: true }).targets, ['ordinary.yml']);
  assert.ok(f.NEVER_FREEZE.has('reddit-engagement-digest.yml'));
  // every allow-listed workflow is a real critical cron in check-cron-health (else the list is dead config)
  const ch = f.parseCriticalCrons(fs.readFileSync('.github/workflows/check-cron-health.yml', 'utf8'));
  for (const file of f.PRESS_NIGHT_FREEZABLE_CRITICAL) assert.ok(ch.has(file), `${file} must be a CRITICAL_CRONS entry`);
  assert.ok(!ch.has('reddit-engagement-digest.yml') || f.NEVER_FREEZE.has('reddit-engagement-digest.yml'));
});

test('BRO-9507/9508: ALWAYS_FREEZABLE_CRITICAL freezes on every freeze, like before they joined CRITICAL_CRONS', () => {
  const workflows = ['historical-backfill.yml', 'poll-loureviews.yml', 'update-theatr.yml', 'other-critical.yml', 'ordinary.yml'].map((n) => wf(n));
  const critical = new Set(['historical-backfill.yml', 'poll-loureviews.yml', 'update-theatr.yml', 'other-critical.yml']);
  const active = new Map(workflows.map((w) => [w.file, 'active']));
  const want = ['historical-backfill.yml', 'ordinary.yml', 'poll-loureviews.yml'];
  assert.deepEqual(f.planFreeze(workflows, critical, active).targets.sort(), want); // manual freeze
  assert.deepEqual(f.planFreeze(workflows, critical, active, { pressNight: true, westEndActive: true }).targets.sort(), want);
  assert.deepEqual(f.planFreeze(workflows, critical, active, { pressNight: true }).targets.sort(), [...want, 'update-theatr.yml'].sort());
  const ch = f.parseCriticalCrons(fs.readFileSync('.github/workflows/check-cron-health.yml', 'utf8'));
  for (const file of f.ALWAYS_FREEZABLE_CRITICAL) {
    assert.ok(ch.has(file), `${file} must be a CRITICAL_CRONS entry`);
    assert.ok(!f.PRESS_NIGHT_FREEZABLE_CRITICAL.has(file), `${file} is in both freeze lists`);
    assert.ok(!f.NEVER_FREEZE.has(file) && !f.NEVER_FREEZE_PATTERN.test(file), `${file} is also never-freeze`);
  }
});

test('planClockFreeze follows the shared window: freeze, extend, unfreeze', () => {
  const s = bw('galileo-2026', '2026-12-06');
  const e = emb(s);
  assert.equal(f.planClockFreeze({ shows: [s], ledger: null, nowMs: e - 4 * H }).action, 'noop');
  const fr = f.planClockFreeze({ shows: [s], ledger: null, nowMs: e - 2 * H });
  assert.equal(fr.action, 'freeze');
  assert.equal(fr.expiresAtMs, e + 6 * H);
  const ledger = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: fr.expiresAtMs, now: e - 2 * H, source: 'clock' }).ledger;
  assert.equal(f.planClockFreeze({ shows: [s], ledger, nowMs: e + 3 * H }).action, 'noop');
  // window over: a clock freeze releases
  assert.equal(f.planClockFreeze({ shows: [s], ledger, nowMs: e + 6 * H + 60000 }).action, 'unfreeze');
  // the show closed or moved: still released rather than waiting for the stale expiry
  assert.equal(f.planClockFreeze({ shows: [{ ...s, status: 'closed' }], ledger, nowMs: e }).action, 'unfreeze');
  // a manual freeze is not released early
  const manual = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: e + 20 * H, now: e - 2 * H, source: 'manual' }).ledger;
  assert.equal(f.planClockFreeze({ shows: [], ledger: manual, nowMs: e }).action, 'noop');
});

test('unknown calendar: never starts a freeze and never releases a live one early', () => {
  assert.equal(f.planClockFreeze({ shows: null, ledger: null, nowMs: T0 }).action, 'hold');
  const ledger = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + 5 * H, now: T0, source: 'clock' }).ledger;
  assert.equal(f.planClockFreeze({ shows: null, ledger, nowMs: T0 + H }).action, 'hold');
  // the absolute expiry still ends it
  assert.equal(f.planUnfreeze(ledger, { now: T0 + 6 * H, auto: true }).reason, 'expired');
});

test('Off-Broadway-only nights never freeze; a West End night is flagged so critical crons stay on', () => {
  const ob = { id: 'ob-2026', category: 'off-broadway', openingDate: '2026-12-06' };
  assert.equal(f.planClockFreeze({ shows: [ob], ledger: null, nowMs: Date.parse('2026-12-07T01:00:00Z') }).action, 'noop');
  const s = bw('galileo-2026', '2026-12-06');
  const we = { id: 'we-2026', category: 'west-end', openingDate: '2026-12-06' };
  const r = f.planClockFreeze({ shows: [s, we], ledger: null, nowMs: emb(s) - H });
  assert.equal(r.action, 'freeze');
  assert.equal(r.westEndActive, true);
});

test('stuckFreeze alerts once a frozen ledger is 60 min past expiry', () => {
  const l = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + 8 * H, now: T0 }).ledger;
  l.disabled = ['a.yml']; l.pending = [];
  assert.equal(f.stuckFreeze(l, T0 + 8 * H + 59 * 60000).stuck, false);
  const s = f.stuckFreeze(l, T0 + 9 * H);
  assert.equal(s.stuck, true);
  assert.deepEqual(s.files, ['a.yml']);
  assert.equal(f.stuckFreeze(null, T0).stuck, false);
});

test('catch-up: one dispatch per scheduled workflow that missed its run, none for those that ran or need inputs', () => {
  const workflows = [wf('missed.yml'), wf('ran.yml'), wf('inputs.yml'), wf('chained.yml', { schedule: false, workflowRun: ['x'] }), wf('nodispatch.yml', { dispatch: false })];
  workflows[2].requiredInputs = true;
  const r = f.catchUpTargets({ released: ['missed.yml', 'ran.yml', 'inputs.yml', 'chained.yml', 'nodispatch.yml', 'gone.yml'], workflows, runsSinceFrozen: new Map([['ran.yml', 2]]) });
  assert.deepEqual(r.targets, [{ file: 'missed.yml', catchUpInput: false }]);
  assert.equal(r.skipped.length, 5);
});

test('ledger store: file backend is atomic and a branch backend round-trips through git', (t) => {
  const dir = makeTmpDir(t, 'frz-');
  const fs1 = store.fileStore(path.join(dir, 'l.json'));
  assert.equal(fs1.read(), null);
  const l = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + H, now: T0 }).ledger;
  fs1.write(l);
  assert.deepEqual(fs1.read(), l);
  assert.deepEqual(fs.readdirSync(dir), ['l.json']); // no stray tmp file
});

test('ledger store: branch backend survives a lost push race and a re-read', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();
  const root = makeTmpDir(t, 'frzgit-');
  const remote = path.join(root, 'remote.git');
  g(root, 'init', '--bare', '-q', remote);
  const clone = (n) => { const d = path.join(root, n); g(root, 'init', '-q', d); g(d, 'remote', 'add', 'origin', remote); return d; };
  const a = clone('a'); const b = clone('b');
  const sa = store.branchStore({ repoDir: a }); const sb = store.branchStore({ repoDir: b });
  assert.equal(sa.read(), null);
  const l1 = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + H, now: T0 }).ledger;
  sa.write(l1, 'first');
  assert.deepEqual(sb.read(), l1);
  const l2 = f.recordDisabled(l1, 'a.yml');
  sb.write(l2, 'second'); // b read the tip, writes on top
  const l3 = f.finishUnfreeze(l2, { stillDisabled: [], now: T0 + 2 * H });
  sa.write(l3, 'third'); // a's cached tip is stale: the write re-reads and still lands
  assert.equal(sb.read().status, 'released');
  assert.ok(Number(g(remote, 'rev-list', '--count', store.BRANCH)) >= 3, 'every save is its own commit');
});

test('catch-up only for crons that actually fired inside the window, and never more than the cap', () => {
  const { expectedFireTimes } = require('../../scripts/lib/cron-fire-rate.js');
  const names = Array.from({ length: 30 }, (_, i) => `w${String(i).padStart(2, '0')}.yml`);
  const workflows = [...names, 'monday-only.yml'].map((n) => wf(n));
  const cronsByFile = new Map(names.map((n) => [n, ['*/30 * * * *']]));
  cronsByFile.set('monday-only.yml', ['0 12 * * 1']); // 2026-12-07 is a Monday but 12:00Z is after the window
  const base = { released: [...names, 'monday-only.yml'], workflows, runsSinceFrozen: new Map(), cronsByFile, fromMs: T0, toMs: T0 + 8 * H, fires: expectedFireTimes };
  const r = f.catchUpTargets(base);
  assert.equal(r.targets.length, f.CATCH_UP_CAP);
  assert.ok(r.skipped.some((s) => s.file === 'monday-only.yml' && s.why === 'no-cron-fire-in-window'));
  assert.equal(r.skipped.filter((s) => s.why === 'over-cap').length, 30 - f.CATCH_UP_CAP);
});

test('audit: a hand-disabled workflow with no ledger entry is flagged; ledger-held and exempt ones are explained', () => {
  const states = new Map([['a.yml', 'disabled_manually'], ['b.yml', 'disabled_manually'], ['c.yml', 'disabled_manually'], ['d.yml', 'active']]);
  const ledger = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + H, now: T0 }).ledger; // a.yml is pending: still explained
  const r = f.auditDisabled({ states, ledger, exempt: new Set(['c.yml']) });
  assert.deepEqual(r.unexplained, ['b.yml']);
  assert.deepEqual(r.explained, ['a.yml', 'c.yml']);
  // a released ledger explains nothing, and an unreadable one concludes nothing
  const released = f.finishUnfreeze({ ...ledger, disabled: ['a.yml'] }, { stillDisabled: [], now: T0 + H });
  assert.deepEqual(f.auditDisabled({ states, ledger: released }).unexplained, ['a.yml', 'b.yml', 'c.yml']);
  assert.equal(f.auditDisabled({ states, ledger: null, ledgerKnown: false }).unknown, true);
});

const cli = require('../../scripts/automation-freeze.js');
const memStore = () => { const writes = []; return { writes, read: () => writes.at(-1)?.l ?? null, write: (l, m) => writes.push({ l: JSON.parse(JSON.stringify(l)), m }) }; };

test('CLI applyFreeze: write-ahead lists every target before the first disable, and a kill mid-run leaves them all recoverable', () => {
  const store = memStore();
  const targets = Array.from({ length: 45 }, (_, i) => `w${i}.yml`);
  let disabledCalls = 0;
  const io = { store, dry: false, now: T0, by: 't', source: 'clock', showIds: [], disable: () => { disabledCalls += 1; if (disabledCalls === 25) throw Object.assign(new Error('killed'), { fatalKill: true }); } };
  // a failing disable is recorded and skipped; simulate the process dying instead by reading the last durable write
  cli.applyFreeze({ prev: null, targets, expiresAtMs: T0 + 8 * H, io });
  assert.equal(store.writes[0].l.pending.length, 45, 'first save is the write-ahead with every target pending');
  const mid = store.writes.find((w) => w.l.disabled.length > 0 && w.l.pending.length > 0).l; // a batched save mid-run
  assert.deepEqual(f.ledgerFiles(mid), targets.slice().sort(), 'a batch save mid-run still lists everything it may have disabled');
  assert.ok(store.writes.length < 10, `ledger writes are batched (${store.writes.length})`);
});

test('CLI applyPartialRelease: releases only what was enabled, keeps the freeze live and everything else recorded', () => {
  const store = memStore();
  let l = f.beginFreeze(null, { targets: ['update-theatr.yml', 'update-mezzanine.yml', 'x.yml'], expiresAtMs: T0 + 8 * H, now: T0 }).ledger;
  for (const t of ['update-theatr.yml', 'update-mezzanine.yml', 'x.yml']) l = f.recordDisabled(l, t);
  const io = { store, dry: false, now: T0 + H, enable: (file) => { if (file === 'update-mezzanine.yml') throw new Error('boom'); } };
  const next = cli.applyPartialRelease({ ledger: l, files: ['update-theatr.yml', 'update-mezzanine.yml'], io });
  assert.equal(next.status, 'frozen');
  assert.deepEqual(next.disabled, ['update-mezzanine.yml', 'x.yml']); // the failed enable stays recorded
});

test('CLI applyUnfreeze: a workflow deleted while frozen (404) is dropped, a real failure stays frozen', () => {
  const store = memStore();
  let l = f.beginFreeze(null, { targets: ['gone.yml', 'bad.yml'], expiresAtMs: T0 + H, now: T0 }).ledger;
  l = f.recordDisabled(f.recordDisabled(l, 'gone.yml'), 'bad.yml');
  const io = { store, dry: false, now: T0 + 2 * H, enable: (file) => { throw new Error(file === 'gone.yml' ? 'HTTP 404: Not Found' : 'HTTP 500'); } };
  const r = cli.applyUnfreeze({ ledger: l, plan: f.planUnfreeze(l, { now: T0 + 2 * H, auto: true }), io });
  assert.deepEqual(r.stillDisabled, ['bad.yml']);
  assert.equal(r.ledger.status, 'frozen');
});

test('stale live ledger: extending gets a fresh cap instead of an expiry in the past', () => {
  const old = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + H, now: T0 }).ledger;
  const later = T0 + 40 * H;
  const r = f.beginFreeze(old, { targets: ['b.yml'], expiresAtMs: later + 6 * H, now: later });
  assert.equal(r.ledger.expiresAt, new Date(later + 6 * H).toISOString());
  assert.deepEqual([...r.ledger.pending].sort(), ['a.yml', 'b.yml']);
});

test('unknown calendar + expired live freeze releases; an unreadable West End embargo counts as a West End night', () => {
  const l = f.beginFreeze(null, { targets: ['a.yml'], expiresAtMs: T0 + H, now: T0, source: 'clock' }).ledger;
  assert.equal(f.planClockFreeze({ shows: null, ledger: l, nowMs: T0 + 2 * H }).action, 'unfreeze');
  const s = bw('galileo-2026', '2026-12-06');
  const brokenWE = { id: 'we-2026', category: 'west-end', openingDate: '2026-12-06', embargoAt: 'not-a-date' };
  const r = f.planClockFreeze({ shows: [s, brokenWE], ledger: null, nowMs: emb(s) - H });
  if (r.action === 'freeze') assert.equal(r.westEndActive, true);
});

test('infrastructure the weekly freeze must not touch stays in NEVER_FREEZE', () => {
  for (const n of ['cron-redispatch.yml', 'daily-digest.yml', 'landed-change-proof.yml', 'land-ref-prune.yml', 'linear-decision-reply-drain.yml', 'linear-unpark-drain.yml', 'lane-recording-import.yml', 'lane-rehearsal-recorded.yml', 'demo-alias-watchdog.yml']) {
    assert.ok(f.NEVER_FREEZE.has(n), n);
    assert.ok(fs.existsSync(`.github/workflows/${n}`), `${n} must exist (else the entry is dead)`);
  }
});

test('workflow wiring: clock dispatches at pf3 and the last sweeps, the freeze job can write the ledger and sees FREEZE_CLOCK_LIVE', () => {
  const clockYml = fs.readFileSync('.github/workflows/press-night-clock.yml', 'utf8');
  assert.match(clockYml, /"\$KIND" = "pf3" \]; then\s+retry gh workflow run automation-freeze\.yml -f action=clock/);
  assert.match(clockYml, /sw3\|swv\) retry gh workflow run automation-freeze\.yml -f action=clock/);
  const frz = fs.readFileSync('.github/workflows/automation-freeze.yml', 'utf8');
  assert.match(frz, /contents: write/);
  assert.match(frz, /FREEZE_CLOCK_LIVE: \$\{\{ vars\.FREEZE_CLOCK_LIVE \}\}/);
  assert.ok(!/already frozen/.test(frz), 'a second freeze extends, it must never fail with "already frozen"');
  assert.match(frz, /cron: '17 \*\/2 \* \* \*'/); // backstop kept
  const { KINDS } = require('../../scripts/lib/press-night-clock.js');
  assert.ok(KINDS.pf3 && KINDS.sw3 && KINDS.swv, 'the kinds the clock hooks into still exist');
});

test('cron-health honors the ledger only while frozen and within 1h of expiry (the jq the workflow runs)', async () => {
  const { spawnSync } = await import('node:child_process');
  if (spawnSync('jq', ['--version']).status !== 0) return; // jq ships on ubuntu-latest, where CI runs this
  const yml = fs.readFileSync('.github/workflows/check-cron-health.yml', 'utf8');
  const m = yml.match(/jq -r '(select\(\.status == "frozen"\)[^']*)'/);
  assert.ok(m, 'the ledger filter must exist in check-cron-health.yml');
  const run = (ledger) => spawnSync('jq', ['-r', m[1]], { input: JSON.stringify(ledger), encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean);
  const l = f.beginFreeze(null, { targets: ['a.yml', 'b.yml'], expiresAtMs: realNowMs() + H, now: realNowMs() }).ledger; // ISO with milliseconds; jq reads the real clock
  assert.deepEqual(run(l), ['a.yml', 'b.yml']);
  assert.deepEqual(run({ ...l, status: 'released' }), []);
  assert.deepEqual(run({ ...l, expiresAt: new Date(realNowMs() - 2 * H).toISOString() }), [], 'a stuck ledger must not hide a real disable');
});

test('catch-up never dispatches a send-path workflow (rule 17), and an ambiguous disable error stays pending', () => {
  const wf = (file) => ({ file, triggers: { schedule: true, dispatch: true }, requiredInputs: false });
  const r = f.catchUpTargets({ released: ['opening-night-broadcast.yml', 'update-x.yml'], workflows: [wf('opening-night-broadcast.yml'), wf('update-x.yml')], runsSinceFrozen: new Map() });
  assert.deepEqual(r.targets, [{ file: 'update-x.yml', catchUpInput: false }]);
  assert.equal(r.skipped[0].why, 'sends-to-people');
  const src = fs.readFileSync(new URL('../../scripts/automation-freeze.js', import.meta.url), 'utf8');
  assert.match(src, /HTTP 4\\d\\d/, 'only a clear 4xx may drop a file from pending');
});

test('restrictToOnly keeps only named targets and rejects never-freeze, critical and unknown files (smoke-test subset)', () => {
  const workflows = [wf('a.yml'), wf('b.yml'), wf('c.yml'), wf('landing.yml')];
  const planned = f.planFreeze(workflows, new Set(['c.yml']), null, {}).targets;
  assert.deepEqual(f.restrictToOnly(planned, ['a.yml', 'b.yml']), { targets: ['a.yml', 'b.yml'], rejected: [] });
  assert.deepEqual(f.restrictToOnly(planned, []).targets, planned, 'empty subset means the full set');
  assert.deepEqual(f.restrictToOnly(planned, ['c.yml', 'nope.yml']).rejected, ['c.yml', 'nope.yml']);
  const nf = [...f.NEVER_FREEZE][0];
  assert.deepEqual(f.restrictToOnly(f.planFreeze([wf(nf)], new Set(), null, {}).targets, [nf]).rejected, [nf]);
});

test('restrictToOnly: a blank supplied subset is refused, never widened to the full set', () => {
  assert.deepEqual(f.restrictToOnly(['a.yml', 'b.yml'], [' ']).targets, []);
  assert.equal(f.restrictToOnly(['a.yml'], [' ', '']).rejected.length, 1);
  assert.deepEqual(f.restrictToOnly(['a.yml'], undefined).targets, ['a.yml']);
});

test('CLI: --only rejects unknown/never-freeze/blank names and refuses while a freeze is live (exit 2, no ledger written)', (t) => {
  const { spawnSync } = require('node:child_process');
  const dir = makeTmpDir(t, 'freeze-only-');
  const ledger = path.join(dir, 'ledger.json');
  const run = (...a) => spawnSync('node', ['scripts/automation-freeze.js', 'freeze', '--dry-run', `--ledger=${ledger}`, ...a], { encoding: 'utf8' });
  const nf = [...f.NEVER_FREEZE][0];
  for (const only of [nf, 'zzz-unknown.yml', ' ', ',,']) {
    const r = run(`--only=${only}`);
    assert.equal(r.status, 2, `only=${JSON.stringify(only)}: ${r.stderr}`);
  }
  assert.equal(fs.existsSync(ledger), false);
  const ok = run('--only=audit-time-bomb-tests.yml');
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /1 workflows to disable/);
  fs.writeFileSync(ledger, JSON.stringify({ status: 'frozen', frozenAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600e3).toISOString(), disabled: ['x.yml'], pending: [] }));
  assert.equal(run('--only=audit-time-bomb-tests.yml').status, 2);
});

test('catch-up skips every real workflow that runs a send script, whatever its file is called (BRO-8902 drill)', () => {
  const dir = '.github/workflows';
  const files = fs.readdirSync(dir).filter((x) => /\.ya?ml$/.test(x));
  const sendRe = /node\s+scripts\/(?:lib\/)?send-[\w-]+\.js/;
  const senders = files.filter((x) => x !== 'test.yml' && sendRe.test(fs.readFileSync(`${dir}/${x}`, 'utf8')));
  assert.ok(senders.includes('money-welcome.yml') && senders.includes('btc-results-preview.yml'), 'fixture: known send jobs found');
  const wf = (file) => ({ file, triggers: { schedule: true, dispatch: true }, requiredInputs: false, sendsToPeople: f.sendsToPeople(file, fs.readFileSync(`${dir}/${file}`, 'utf8')) });
  const r = f.catchUpTargets({ released: senders, workflows: senders.map(wf), runsSinceFrozen: new Map() });
  assert.deepEqual(r.targets, [], `send jobs a catch-up would fire: ${r.targets.map((t) => t.file).join(', ')}`);
  assert.equal(f.sendsToPeople('update-x.yml', 'run: node scripts/update-x.js'), false, 'an ordinary job still catches up');
});

// BRO-9000: the expiry kick vercel-deploy.yml runs so an expired freeze is released within ~20 min, not 8-12h.
test('planExpiryKick: kicks only a frozen, expired ledger with no freeze run in flight, backing off to hourly after expiry', () => {
  const exp = T0 + 1 * H;
  const frozen = { status: 'frozen', expiresAt: new Date(exp).toISOString(), disabled: ['a.yml'] };
  const iso = (ms) => new Date(ms).toISOString();
  const M = 60000;
  assert.equal(f.planExpiryKick({ ledger: null, nowMs: exp + H }).reason, 'not-frozen');
  assert.equal(f.planExpiryKick({ ledger: { status: 'released', expiresAt: iso(exp) }, nowMs: exp + H }).reason, 'not-frozen');
  assert.equal(f.planExpiryKick({ ledger: { status: 'frozen', expiresAt: 'garbage' }, nowMs: exp + H }).reason, 'expiry-unreadable');
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp - M }).reason, 'not-expired');
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + M }).reason, 'not-expired', 'grace lets the clock release first');
  const k = f.planExpiryKick({ ledger: frozen, nowMs: exp + 15 * M, runs: [{ status: 'completed', created_at: iso(exp - 30 * M) }] });
  assert.equal(k.kick, true);
  assert.equal(k.lateMin, 15);
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + 15 * M, runs: [{ status: 'queued', created_at: iso(exp - H) }] }).reason, 'freeze-run-in-flight');
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + 15 * M, runs: [{ status: 'completed', created_at: iso(exp + 10 * M) }] }).reason, 'cooldown');
  const three = [5, 20, 35].map((m) => ({ status: 'completed', created_at: iso(exp + m * M) }));
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + 60 * M, runs: three }).reason, 'slow-cooldown', 'an unreleasable expired freeze backs off');
  assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + 60 * M, runs: three.slice(0, 2) }).kick, true);
  const slow = f.planExpiryKick({ ledger: frozen, nowMs: exp + 96 * M, runs: three });
  assert.equal(slow.kick, true, 'after the fast kicks it still retries hourly, so the clock can page STUCK FREEZE');
  assert.equal(slow.reason, 'expired-unreleased-slow');
  for (const status of ['in_progress', 'waiting', 'pending', 'requested']) {
    assert.equal(f.planExpiryKick({ ledger: frozen, nowMs: exp + 15 * M, runs: [{ status, created_at: iso(exp - H) }] }).reason, 'freeze-run-in-flight', status);
  }
});

test('freeze-expiry-kick CLI: dry run against fixtures', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const dir = makeTmpDir(t, 'freeze-kick-');
  const ledgerFile = path.join(dir, 'ledger.json');
  const runsFile = path.join(dir, 'runs.json');
  fs.writeFileSync(ledgerFile, JSON.stringify({ status: 'frozen', expiresAt: '2026-12-08T14:22:13Z', disabled: ['a.yml'] }));
  fs.writeFileSync(runsFile, JSON.stringify([{ status: 'completed', created_at: '2026-12-08T14:07:00Z' }]));
  const cli = path.join(path.dirname(new URL(import.meta.url).pathname), '../../scripts/freeze-expiry-kick.js');
  const run = (now) => execFileSync('node', [cli, '--dry-run', `--ledger=${ledgerFile}`, `--runs=${runsFile}`, `--now=${now}`], { encoding: 'utf8' });
  assert.match(run('2026-12-08T14:40:00Z'), /DRY RUN, would dispatch automation-freeze\.yml action=clock: freeze expired 17 min ago/);
  assert.match(run('2026-12-08T14:20:00Z'), /no kick \(not-expired\)/);
});

// BRO-9147: GitHub starts a daily cron 7-9h late; a run delayed into the freeze is dropped, and the release catch-up only
// looked inside [frozenAt, now], so the pre-freeze fire was never replayed. Opted-in workflows get a lookback + per-fire check.
test('catch-up (BRO-9147): an opted-in 14:00 fire with no run before an 18:00 freeze is replayed; a later run covers it; others unchanged', () => {
  const { expectedFireTimes } = require('../../scripts/lib/cron-fire-rate.js');
  const D = Date.parse('2026-12-09T00:00:00Z');
  const frozenAt = D + 18 * H;
  const toMs = D + 27 * H; // 03:00 next day
  const mk = (file, catchUpInput) => ({ file, catchUpInput, triggers: { schedule: true, dispatch: true }, requiredInputs: false });
  const cronsByFile = new Map([['opt.yml', ['0 14 * * 1-6']], ['plain.yml', ['0 14 * * 1-6']]]);
  const base = { released: ['plain.yml', 'opt.yml'], workflows: [mk('opt.yml', true), mk('plain.yml', false)], runsSinceFrozen: new Map(), cronsByFile, fromMs: frozenAt, toMs, fires: expectedFireTimes };
  // last run the day before: the 14:00 fire never ran
  const miss = f.catchUpTargets({ ...base, lastRunMs: new Map([['opt.yml', D - 10 * H]]) });
  assert.deepEqual(miss.targets, [{ file: 'opt.yml', catchUpInput: true }], 'opted-in is replayed; the non-opted workflow keeps today\'s window and is NOT targeted');
  assert.ok(miss.skipped.some((s) => s.file === 'plain.yml' && s.why === 'no-cron-fire-in-window'));
  // a run created after the fire covers it
  assert.deepEqual(f.catchUpTargets({ ...base, lastRunMs: new Map([['opt.yml', D + 15 * H]]) }).targets, []);
  // never ran = replay; API error = covered, never dispatch on doubt
  assert.equal(f.catchUpTargets({ ...base, lastRunMs: new Map([['opt.yml', 0]]) }).targets.length, 1);
  assert.equal(f.catchUpTargets({ ...base, lastRunMs: new Map([['opt.yml', 'unknown']]) }).targets.length, 0);
});

test('catch-up (BRO-9147): opted-in targets are ordered before the cap and never cut by it', () => {
  const { expectedFireTimes } = require('../../scripts/lib/cron-fire-rate.js');
  const names = Array.from({ length: 25 }, (_, i) => `w${String(i).padStart(2, '0')}.yml`);
  const mk = (file, catchUpInput) => ({ file, catchUpInput, triggers: { schedule: true, dispatch: true }, requiredInputs: false });
  const workflows = [...names.map((n) => mk(n, false)), mk('zz-opted.yml', true)];
  const cronsByFile = new Map([...names, 'zz-opted.yml'].map((n) => [n, ['0 14 * * 1-6']]));
  const D = Date.parse('2026-12-09T00:00:00Z');
  const r = f.catchUpTargets({ released: [...names, 'zz-opted.yml'], workflows, runsSinceFrozen: new Map(), cronsByFile, fromMs: D + 12 * H, toMs: D + 20 * H, fires: expectedFireTimes, lastRunMs: new Map([['zz-opted.yml', D - H]]) });
  assert.equal(r.targets.length, f.CATCH_UP_CAP);
  assert.equal(r.targets[0].file, 'zz-opted.yml');
});

test('catch-up (BRO-9147): input parsing is exact; a required input needs a default; unparsable yaml opts OUT', () => {
  const y = (inputs) => `on:\n  schedule:\n    - cron: '0 14 * * 1-6'\n  workflow_dispatch:\n    inputs:\n${inputs}\n`;
  const catchUp = '      catch_up:\n        type: boolean\n        default: false';
  const reqDefault = '      a:\n        required: true\n        default: all\n        type: choice';
  const reqNoDefault = '      a:\n        required: true\n        type: choice';
  assert.deepEqual(f.dispatchInputInfo(y(`${reqDefault}\n${catchUp}`)), { catchUpInput: true, requiredInputs: false });
  assert.deepEqual(f.dispatchInputInfo(y(`${reqNoDefault}\n${catchUp}`)), { catchUpInput: true, requiredInputs: true });
  assert.deepEqual(f.dispatchInputInfo(y(reqDefault)), { catchUpInput: false, requiredInputs: true }, 'no opt-in: today\'s conservative required check');
  assert.equal(f.dispatchInputInfo('on: [unclosed\n  catch_up: boolean: x:').catchUpInput, false);
});

test('catch-up (BRO-9147) class guard: scrape-new-aggregators opts in, and a catch-up run keeps the paid Google fallback off', () => {
  const text = fs.readFileSync('.github/workflows/scrape-new-aggregators.yml', 'utf8');
  assert.deepEqual(f.dispatchInputInfo(text), { catchUpInput: true, requiredInputs: false }, 'declares boolean catch_up and every required input has a default');
  const step = text.slice(text.indexOf('SKIP_FLAG="--skip-google-fallback"'));
  const wdBranch = step.indexOf('"workflow_dispatch" ]');
  const catchBranch = step.indexOf('"${INPUT_CATCH_UP}" = "true"');
  assert.match(text, /INPUT_CATCH_UP: \$\{\{ inputs\.catch_up \}\}/);
  assert.ok(wdBranch > 0 && catchBranch > wdBranch, 'the catch_up override must come after (and beat) the workflow_dispatch branch');
  assert.match(step.slice(catchBranch, catchBranch + 200), /SKIP_FLAG="--skip-google-fallback"/);
});

test('catch-up (BRO-9147): a dispatch sends inputs[catch_up] only for an opted-in workflow (GitHub 422s undeclared inputs)', () => {
  const src = fs.readFileSync('scripts/automation-freeze.js', 'utf8');
  assert.match(src, /catchUpInput \? \['-f', 'inputs\[catch_up\]=true'\] : \[\]/);
});

// BRO-9147 ship-check: a botched edit left `function sendsToPeople` declared twice (legal in sloppy JS, so nothing failed).
test('automation-freeze.js declares each top-level function once', () => {
  const src = fs.readFileSync('scripts/lib/automation-freeze.js', 'utf8');
  const names = [...src.matchAll(/^function\s+(\w+)/gm)].map((m) => m[1]);
  const dup = names.filter((n, i) => names.indexOf(n) !== i);
  assert.deepEqual(dup, []);
});

// BRO-9188: the freeze workflow runs without `npm ci`; any non-builtin package the freeze scripts require must be installed by the workflow,
// or the require fails silently into a fallback (js-yaml missing made every catch-up dispatch bare on 2026-12-11).
test('automation-freeze.yml installs every third-party package the freeze scripts require', () => {
  const wf = fs.readFileSync('.github/workflows/automation-freeze.yml', 'utf8');
  const files = ['scripts/automation-freeze.js', 'scripts/lib/automation-freeze.js', 'scripts/lib/cron-fire-rate.js'];
  const pkgs = new Set();
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/require\(\s*['"]([^'".\/][^'"]*)['"]\s*\)/g)) {
      const name = m[1].replace(/^node:/, '');
      if (!require('node:module').builtinModules.includes(name.split('/')[0])) pkgs.add(name);
    }
  }
  for (const p of pkgs) assert.ok(new RegExp(`npm (install|i|ci)[^\\n]*\\b${p}\\b`).test(wf), `automation-freeze.yml must install ${p}`);
});
