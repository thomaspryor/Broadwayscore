import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const yaml = require('js-yaml');
const { makeTmpDir } = require('./tmpdir-for-tests.js');
const { decideCorePush, changedRowKeys, OWNABLE_FILES } = require('./core-push-gate.js');
const { invokesValidate } = require('./always-commit-after-validate.js');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// The real Dec 22 refusal: a closed West End show the job never touched.
const OLD = 'Closed show "Liberace & Liza" (liberace-liza-west-end-2026) has no closingDate';
const out = (...errs) => [...errs.map((e) => `❌ ERROR: ${e}`), `❌ FAILED: ${errs.length} error(s) found`].join('\n');
const ask = (o) => decideCorePush({
  baseline: { exitCode: 1, output: out(OLD) }, postExitCode: 1, postOutput: out(OLD),
  changedShowIds: ['degenerates-off-west-end-2026'], otherCoreFilesChanged: [], ...o,
});

test('BRO-7976: an error that was there before the job ran does not refuse its edits (Dec 19 and 22)', () => {
  const d = ask({});
  assert.equal(d.action, 'push');
  assert.deepEqual(d.preExisting, [OLD]);
});

test('a new error on a show this job changed puts that show back', () => {
  const d = ask({ postOutput: out(OLD, 'Show "Degenerates" (degenerates-off-west-end-2026) has a bad synopsis') });
  assert.deepEqual([d.action, d.revertIds], ['revert', ['degenerates-off-west-end-2026']]);
});

test('an old error on a show this job changed also puts it back: the same words can hide a new problem', () => {
  assert.deepEqual(ask({ changedShowIds: ['liberace-liza-west-end-2026', 'x-2026'] }).revertIds, ['liberace-liza-west-end-2026']);
});

test('everything uncertain is refused', () => {
  assert.equal(ask({ postOutput: out(OLD, 'awards.json is broken') }).action, 'refuse', 'new error naming no changed show');
  assert.equal(ask({ postOutput: out(OLD, 'awards.json is broken', 'Show "D" (degenerates-off-west-end-2026) bad') }).action, 'refuse', 'mixed');
  assert.equal(ask({ postOutput: `❌ ERROR: ${OLD}\nTypeError: boom` }).action, 'refuse', 'an old error, then a crash before the rest was checked');
  assert.equal(ask({ baseline: { exitCode: 1, output: `❌ ERROR: ${OLD}\nTypeError: boom` } }).action, 'refuse', 'baseline crashed half way');
  assert.equal(ask({ postOutput: out(OLD, OLD) }).action, 'refuse', 'a second row with the same words');
  assert.equal(ask({ postOutput: 'TypeError: boom' }).action, 'refuse', 'crash after');
  assert.equal(ask({ baseline: { exitCode: 1, output: 'TypeError: boom' } }).action, 'refuse', 'crash before');
  assert.equal(ask({ baseline: null }).action, 'refuse', 'no baseline');
  assert.equal(ask({ changedShowIds: null }).action, 'refuse', 'no snapshot');
  assert.equal(ask({ otherCoreFilesChanged: ['reviews.json'] }).action, 'refuse', 'another core file changed');
  assert.equal(ask({ afterRevert: true, postOutput: out(OLD, 'Show "D" (degenerates-off-west-end-2026) bad') }).action, 'refuse', 'still failing after the revert');
});

test('a clean pass needs no baseline', () => {
  assert.equal(ask({ postExitCode: 0, postOutput: '', baseline: null }).action, 'push');
});

// The CLI, end to end, with a stand-in validator so the test takes no minutes.
function sandbox(t, shows, { changed = shows } = {}) {
  const dir = makeTmpDir(t, 'core-push-');
  for (const d of ['scripts/lib', 'data', 'snap', 'tmp']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const fake = path.join(dir, 'fake.js');
  fs.writeFileSync(fake, `const fs=require('fs');const s=JSON.parse(fs.readFileSync(${JSON.stringify(path.join(dir, 'data/shows.json'))})).shows;
const bad=s.filter(x=>x.bad);bad.forEach(x=>console.log('❌ ERROR: Show "'+x.title+'" ('+x.id+') is bad'));
if(bad.length)console.log('❌ FAILED: '+bad.length+' error(s) found');
if(bad.length&&!process.argv.includes('--dry-run'))fs.writeFileSync(process.env.RUNNER_TEMP+'/.skip-push-core-data','x');process.exit(bad.length?1:0);`);
  const write = (p, s) => fs.writeFileSync(path.join(dir, p), JSON.stringify({ shows: s }, null, 2));
  write('data/shows.json', shows); write('snap/shows.json', shows);
  const run = (...args) => spawnSync(process.execPath, [path.join(REPO, 'scripts/validate-core-push.js'), ...args], {
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, RUNNER_TEMP: path.join(dir, 'tmp'), CORE_DATA_SNAPSHOT_DIR: path.join(dir, 'snap'), VALIDATE_CORE_PUSH_SCRIPT: fake, VALIDATE_CORE_PUSH_SHOWS: path.join(dir, 'data/shows.json'), GITHUB_STEP_SUMMARY: '' },
  });
  return { run, edit: () => write('data/shows.json', changed), shows: () => JSON.parse(fs.readFileSync(path.join(dir, 'data/shows.json'))).shows,
    marker: path.join(dir, 'tmp/.skip-push-core-data') };
}
const show = (id, extra = {}) => ({ id, title: id, slug: id, ...extra });

test('CLI: an old bad row stays, the job\'s edit ships, the refusal marker is cleared', (t) => {
  const s = sandbox(t, [show('a-2026', { bad: 1 }), show('b-2026')], { changed: [show('a-2026', { bad: 1 }), show('b-2026', { synopsis: 'new' })] });
  assert.equal(s.run('--baseline').status, 0);
  assert.equal(fs.existsSync(s.marker), false);
  s.edit();
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(s.marker), false);
  assert.equal(s.shows()[1].synopsis, 'new');
});

test('CLI: a show the job broke is put back and the rest ships', (t) => {
  const s = sandbox(t, [show('a-2026', { bad: 1 }), show('b-2026'), show('c-2026')],
    { changed: [show('a-2026', { bad: 1 }), show('b-2026', { bad: 1 }), show('c-2026', { synopsis: 'new' })] });
  s.run('--baseline'); s.edit();
  const r = s.run();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(s.shows().map((x) => [x.bad, x.synopsis]), [[1, undefined], [undefined, undefined], [undefined, 'new']]);
  assert.equal(fs.existsSync(s.marker), false);
});

test('CLI: no baseline, or a refusal already in place, keeps the push refused', (t) => {
  const rows = [show('a-2026', { bad: 1 }), show('b-2026')];
  const none = sandbox(t, rows);
  assert.equal(none.run().status, 1);
  assert.equal(fs.existsSync(none.marker), true);
  const earlier = sandbox(t, rows);
  earlier.run('--baseline');
  fs.writeFileSync(earlier.marker, 'earlier step');
  assert.equal(earlier.run().status, 1);
  assert.equal(fs.existsSync(earlier.marker), true);
  const fixable = sandbox(t, [show('a-2026')], { changed: [show('a-2026', { bad: 1 })] });
  fixable.run('--baseline'); fixable.edit();
  fs.writeFileSync(fixable.marker, 'earlier step');
  assert.equal(fixable.run().status, 1, 'putting a show back must not clear another step\'s refusal');
  assert.equal(fs.existsSync(fixable.marker), true);
});

// BRO-9823: 7 money-job runs from Dec 13 to 22 threw their work away over shows
// they never touched, because the gate refused any job that edits commercial.json.
const money = (o = {}, rows = ['ragtime']) => ask({ changedShowIds: [], otherCoreFilesChanged: ['commercial.json'], ownedRowsChanged: { 'commercial.json': rows }, ...o });

test('BRO-9823: a job that owns commercial.json ships past an old error it did not cause', () => {
  assert.equal(money().action, 'push');
  assert.equal(ask({ otherCoreFilesChanged: ['commercial.json'] }).action, 'refuse', 'changed without being declared');
  const oldRow = 'commercial.json: "hamilton" has recouped=true but missing recoupedDate';
  assert.equal(money({ baseline: { exitCode: 1, output: out(oldRow) }, postOutput: out(oldRow) }).action, 'push', 'an old error on a row it did not change');
});

test('BRO-9823: an owned file never ships a problem the job may have caused', () => {
  const bad = 'commercial.json: "ragtime" has recouped=true but missing recoupedDate';
  assert.equal(money({ postOutput: out(OLD, bad) }).action, 'refuse', 'new error');
  assert.equal(money({ baseline: { exitCode: 1, output: out(bad) }, postOutput: out(bad) }).action, 'refuse', 'old words on a row it changed');
  assert.equal(money({ postOutput: out(OLD, 'commercial.json parse error: x') }).action, 'refuse', 'file-level error');
  const meta = 'commercial.json missing _meta.designations object';
  assert.equal(money({ baseline: { exitCode: 1, output: out(meta) }, postOutput: out(meta) }).action, 'refuse', 'an old error about the whole file');
  assert.equal(money({}, null).action, 'refuse', 'rows unreadable');
  assert.equal(money({ otherCoreFilesChanged: ['commercial.json', 'reviews.json'], ownedRowsChanged: { 'commercial.json': ['ragtime'], 'reviews.json': [] } }).action, 'refuse', 'reviews.json can never be owned');
  assert.ok(!OWNABLE_FILES.includes('reviews.json'));
});

test('changedRowKeys names added, removed and edited rows', () => {
  assert.deepEqual(changedRowKeys({ shows: { a: 1, b: { x: 1 }, c: 1 } }, { shows: { a: 1, b: { x: 2 }, d: 1 } }), ['b', 'c', 'd']);
  assert.equal(changedRowKeys({ shows: {} }, {}), null);
});

test('CLI --owns: commercial.json ships past an old bad show; undeclared or extra files are refused', (t) => {
  const rows = [show('a-2026', { bad: 1 })];
  const make = (files) => {
    const s = sandbox(t, rows);
    const dir = path.dirname(path.dirname(s.marker));
    for (const [f, before] of files) for (const d of ['snap', 'data']) fs.writeFileSync(path.join(dir, d, f), before);
    s.run('--baseline');
    for (const [f, , after] of files) fs.writeFileSync(path.join(dir, 'data', f), after);
    return s;
  };
  const commercial = ['commercial.json', '{"shows":{"r":{"c":1}}}', '{"shows":{"r":{"c":2}}}'];
  const ok = make([commercial]);
  const r = ok.run('--owns=commercial.json');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fs.existsSync(ok.marker), false);
  for (const [files, args, why] of [
    [[commercial], [], 'not declared'],
    [[commercial, ['reviews.json', '[]', '[1]']], ['--owns=commercial.json'], 'reviews.json changed too'],
    [[commercial], ['--owns=commercial.json,reviews.json'], 'reviews.json declared'],
    [[[commercial[0], commercial[1], '{"shows":']], ['--owns=commercial.json'], 'unreadable file'],
  ]) {
    const s = make(files);
    assert.equal(s.run(...args).status, 1, why);
    assert.equal(fs.existsSync(s.marker), true, why);
  }
});

// Class guard. A scheduled job that pushes core data after a raw
// validate-data.js run loses its whole day to any unrelated bad row.
const EXEMPT = {
  'audit-reverse-discovery.yml': 'runs every 6 hours, so a refused backfill is retried the same day, and it alerts',
  'weekly-grosses.yml': 'edits grosses.json',
  'scrape-new-aggregators.yml': 'adds reviews',
  'discover-opera-shows.yml': 'adds new shows: its own errors are the point of the check',
  'promote-owe-venue-candidates.yml': 'adds new shows',
  'promote-we-aggregator.yml': 'adds new shows',
};

function scheduledRawValidators() {
  const dir = path.join(REPO, '.github/workflows');
  const raw = [], gated = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.yml'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    if (!/push-core-data/.test(text) || !/^\s+- cron:/m.test(text)) continue;
    for (const job of Object.values(yaml.load(text).jobs || {})) {
      const steps = (job.steps || []).map((s) => ({ uses: String(s.uses || ''), run: String(s.run || '').replace(/^\s*#.*$/gm, '') }));
      if (!steps.some((s) => /push-core-data/.test(s.uses))) continue;
      const base = steps.findIndex((s) => /validate-core-push\.js --baseline/.test(s.run));
      const gate = steps.findIndex((s) => /validate-core-push\.js(?! --baseline)/.test(s.run));
      if (gate >= 0) gated.push({ f, base, gate, steps });
      else if (steps.some((s) => invokesValidate(s.run)) && !steps.some((s) => /check-validation-setdiff\.js/.test(s.run))) raw.push(f);
    }
  }
  return { raw, gated };
}

test('class guard: scheduled core-data jobs compare errors before and after, or are exempt by name', () => {
  const { raw, gated } = scheduledRawValidators();
  assert.deepEqual(raw.filter((f) => !EXEMPT[f]), [], 'use scripts/validate-core-push.js (--baseline first), or add a reason to EXEMPT');
  assert.deepEqual(Object.keys(EXEMPT).filter((f) => !raw.includes(f)), [], 'stale exemption');
  assert.ok(gated.length >= 9);
  for (const { f, base, steps } of gated) {
    assert.ok(base >= 0, `${f}: no --baseline step, so every failure is refused`);
    const early = steps.slice(0, base).filter((s) => /node scripts\/(?!validate-core-push)/.test(s.run));
    assert.deepEqual(early.map((s) => s.run), [], `${f}: a script runs before the --baseline step`);
  }
});
