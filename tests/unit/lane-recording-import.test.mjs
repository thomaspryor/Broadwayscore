// BRO-6663: the morning-after import turns an encrypted lane recording (workflow artifact) into a durable plaintext copy in
// the private repo that the recorded-night loader replays with no key. Fixtures are real recordings made with the lane's own recorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rec = require('../../scripts/lib/opening-night-lane/fetch-recording.js');
const { loadRecording, replayFetchFrom } = require('../../scripts/lib/lane-recorded-nights/recording-night.js');
const imp = require('../../scripts/lib/lane-recorded-nights/recording-import.js');

const ENV = { LANE_RECORDING_KEY: 'k1', REVIEW_TEXTS_TOKEN: 'tok' };
const KEY = rec.keyFromEnv(ENV);
const encryptWith = (key, text) => { // same format as the recorder: iv(12) + tag(16) + ciphertext
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bro6663-'));
const PAGE_A = '<html><a href="https://x.example/review">SECRET-ROUNDUP-A</a></html>';
const PAGE_B = '<html><a href="https://x.example/review2">SECRET-ROUNDUP-B</a></html>';

/** Record a small night into <base>/<nested...> the way an uploaded artifact nests it. */
async function makeArtifact({ nested = ['_temp', 'shadow', 'recording'], key = KEY, pages = [PAGE_A, PAGE_B], opts = {} } = {}) {
  const base = tmp();
  const dir = path.join(base, ...nested);
  let clock = 1000;
  const r = rec.createFetchRecorder({ dir, key, now: () => clock, ...opts });
  let i = 0;
  const f = r.wrapFetchText(async () => pages[i++ % pages.length]);
  await f('https://agg.example/one');
  clock += 120000; await f('https://agg.example/two');
  return base;
}
const meta = (artifactId = 1) => ({ artifactId, artifactName: 'lane-shadow-demo-2026-11-08', runId: 9, headBranch: 'main' });
const base = { show: 'demo', night: '2026-11-08', kind: 'shadow' };
const cands = (env = ENV) => imp.candidateKeys(env);
const allFiles = (d) => fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile());

test('imports a nested artifact: decrypts, lands in the archive layout, and the loader replays it with no key', async () => {
  const src = await makeArtifact();
  const root = tmp();
  const r = imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta() });
  assert.equal(r.status, 'imported');
  const dest = path.join(root, 'demo', '2026-11-08', 'shadow');
  assert.ok(fs.existsSync(path.join(dest, 'fetches.jsonl')));
  assert.ok(allFiles(path.join(dest, 'pages')).every((f) => f.endsWith('.html.gz')));
  const m = JSON.parse(fs.readFileSync(path.join(dest, 'meta.json'), 'utf8'));
  assert.equal(m.keyId, 'key');
  assert.equal(m.artifactId, 1);
  assert.equal(m.pages, 2);
  assert.ok(!JSON.stringify(m).includes(KEY.toString('hex')), 'meta carries no key material');
  const loaded = loadRecording(dest);
  let clock = 0;
  const fetch = replayFetchFrom(loaded, { now: () => clock, startMs: 0 });
  assert.equal((await fetch('https://agg.example/one')).content, PAGE_A);
  clock = 120000;
  assert.equal((await fetch('https://agg.example/two')).content, PAGE_B);
  const v = await imp.verifyArchive(root);
  assert.deepEqual(v.failures, []);
  assert.equal(v.nights[0].replayed, 2);
});

test('the same artifact again is skipped; a new artifact with fewer pages is refused; one with at least as many replaces', async () => {
  const root = tmp();
  const full = await makeArtifact();
  assert.equal(imp.importRecording({ srcDir: full, root, ...base, candidates: cands(), meta: meta(1) }).status, 'imported');
  assert.equal(imp.importRecording({ srcDir: full, root, ...base, candidates: cands(), meta: meta(1) }).status, 'skipped-same');
  const thin = await makeArtifact({ pages: [PAGE_A] });
  const s = imp.importRecording({ srcDir: thin, root, ...base, candidates: cands(), meta: meta(2) });
  assert.equal(s.status, 'skipped-smaller');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'demo/2026-11-08/shadow/meta.json'), 'utf8')).artifactId, 1);
  const again = await makeArtifact();
  const r = imp.importRecording({ srcDir: again, root, ...base, candidates: cands(), meta: meta(3) });
  assert.equal(r.status, 'imported');
  assert.equal(r.replaced, true);
});

test('keys: an old rotated key still decrypts; a wrong set is undecryptable with a stable set id', async () => {
  const old = rec.keyFromEnv({ REVIEW_TEXTS_TOKEN: 'old-token' });
  const src = await makeArtifact({ key: old });
  const root = tmp();
  const bad = imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta() });
  assert.equal(bad.status, 'undecryptable');
  assert.equal(bad.candidateSet, imp.candidateSetId(cands()));
  assert.notEqual(imp.candidateSetId(cands()), imp.candidateSetId(cands({ ...ENV, LANE_RECORDING_OLD_KEYS: 'token:old-token' })));
  const ok = imp.importRecording({ srcDir: src, root, ...base, candidates: cands({ ...ENV, LANE_RECORDING_OLD_KEYS: 'token:old-token' }), meta: meta() });
  assert.equal(ok.status, 'imported');
  assert.equal(ok.keyId, 'old-1');
  assert.equal(fs.existsSync(path.join(root, 'demo/2026-11-08/shadow.importing')), false);
  assert.equal(imp.importRecording({ srcDir: src, root: tmp(), ...base, candidates: [], meta: meta() }).status, 'no-keys');
});

test('a tampered page is rejected and nothing is written; errors name no page text', async () => {
  const src = await makeArtifact();
  const root = tmp();
  const pageFile = allFiles(src).find((f) => f.endsWith('.enc'));
  const buf = fs.readFileSync(pageFile); buf[buf.length - 1] ^= 1; fs.writeFileSync(pageFile, buf);
  const r = imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta() });
  assert.ok(['undecryptable', 'error'].includes(r.status));
  assert.ok(!JSON.stringify(r).includes('SECRET'));
  assert.equal(fs.existsSync(path.join(root, 'demo')), false);
});

test('a page whose body does not match its hash name is an integrity error', async () => {
  const src = await makeArtifact();
  const root = tmp();
  const pageFile = allFiles(src).find((f) => f.endsWith('.enc'));
  fs.writeFileSync(pageFile, encryptWith(KEY, 'different body'));
  const r = imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta() });
  assert.equal(r.status, 'error');
  assert.match(r.detail, /hash/);
});

test('no recording and two recordings in one artifact', async () => {
  assert.equal(imp.importRecording({ srcDir: tmp(), root: tmp(), ...base, candidates: cands() }).status, 'no-recording');
  const one = await makeArtifact();
  const two = await makeArtifact({ nested: ['other'] });
  fs.cpSync(two, one, { recursive: true });
  assert.equal(imp.importRecording({ srcDir: one, root: tmp(), ...base, candidates: cands() }).status, 'error');
});

test('a recording with no stored bodies (date-checks only) imports with keyId none and needs no key', async () => {
  const src = tmp();
  const dir = path.join(src, 'recording');
  fs.mkdirSync(path.join(dir, 'pages'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fetches.jsonl'), `${JSON.stringify({ t: 0, url: 'https://o.example/a', kind: 'date-check', status: 'ok', publishDate: '2026-11-08T20:00:00Z' })}\n`);
  const r = imp.importRecording({ srcDir: src, root: tmp(), ...base, candidates: [], meta: meta() });
  assert.equal(r.status, 'imported');
  assert.equal(r.keyId, 'none');
});

test('budgets: a night or the whole root over its byte budget is refused, nothing written', async () => {
  const src = await makeArtifact();
  const root = tmp();
  assert.equal(imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta(), maxNightBytes: 10 }).status, 'over-budget');
  assert.equal(imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta(), maxTotalBytes: 10 }).status, 'over-budget');
  assert.equal(fs.existsSync(path.join(root, 'demo')), false);
});

test('retention keeps the newest nights per show', async () => {
  const root = tmp();
  for (const n of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) fs.mkdirSync(path.join(root, 'demo', n, 'shadow'), { recursive: true });
  assert.deepEqual(imp.applyRetention(root, 2), ['demo/2026-11-01', 'demo/2026-11-02']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'demo')).sort(), ['2026-11-03', '2026-11-04']);
});

test('artifact names parse to show, night and kind', () => {
  assert.deepEqual(imp.parseArtifactName('lane-shadow-the-imaginary-invalid-2026-11-08'), { kind: 'shadow', show: 'the-imaginary-invalid', night: '2026-11-08' });
  assert.deepEqual(imp.parseArtifactName('lane-recording-demo-2026-11-09'), { kind: 'recording', show: 'demo', night: '2026-11-09' });
  assert.equal(imp.parseArtifactName('something-else'), null);
});

test('assertPrivateDest refuses a non-ignored path inside the public worktree and accepts outside or ignored ones', () => {
  const inside = path.join(process.cwd(), 'tests', 'unit', '__bro6663_plaintext__');
  try {
    assert.throws(() => imp.assertPrivateDest(inside), /not git-ignored/);
    assert.ok(imp.assertPrivateDest(tmp()));
    const ignored = path.join(process.cwd(), 'data', 'lane-recordings');
    assert.ok(imp.assertPrivateDest(ignored));
  } finally {
    fs.rmSync(inside, { recursive: true, force: true });
    try { fs.rmdirSync(path.join(process.cwd(), 'data', 'lane-recordings')); } catch { /* not empty or absent */ }
  }
});

// ---- CLI ----
import { spawnSync } from 'node:child_process';
const cli = (args, env = {}) => spawnSync(process.execPath, ['scripts/lane-recording-import.js', ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });

test('CLI: imports a fixture, replays it (--verify), exits 78 with no key, and prints no page text', async () => {
  const src = await makeArtifact();
  const root = tmp();
  const args = [`--archive=${root}`, `--from=${src}`, '--show=demo', '--night=2026-11-08', '--kind=shadow', '--artifact-id=5'];
  const none = cli(args);
  assert.equal(none.status, 78, none.stdout + none.stderr);
  assert.equal(fs.existsSync(path.join(root, 'demo')), false);
  const ok = cli(args, ENV);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /imported demo 2026-11-08 shadow: 2 pages/);
  assert.ok(!(ok.stdout + ok.stderr).includes('SECRET'), 'no page text in output');
  assert.ok(!(ok.stdout + ok.stderr).includes(ENV.REVIEW_TEXTS_TOKEN), 'no secret in output');
  const spaced = cli(['--archive', root, '--verify']);
  assert.equal(spaced.status, 0, 'space-separated flag form (used by the workflow) works: ' + spaced.stdout + spaced.stderr);
  const v = cli([`--archive=${root}`, '--verify']);
  assert.equal(v.status, 0, v.stdout + v.stderr);
  assert.match(v.stdout, /verify demo\/2026-11-08\/shadow: 2\/2 bodies replayed/);
  assert.equal(cli(args, ENV).status, 0, 'a second run is a no-op');
});

test('CLI: an undecryptable recording fails once and is quiet-skipped until the key set changes', async () => {
  const src = await makeArtifact({ key: rec.keyFromEnv({ LANE_RECORDING_KEY: 'lost' }) });
  const root = tmp();
  const args = [`--archive=${root}`, `--from=${src}`, '--show=demo', '--night=2026-11-08', '--kind=shadow', '--artifact-id=7'];
  const first = cli(args, ENV);
  assert.equal(first.status, 1);
  assert.match(first.stdout, /no available key decrypts/);
  assert.ok(fs.existsSync(path.join(root, '_undecryptable', 'shadow-demo-2026-11-08.json')));
});

test('discoverArtifacts: newest non-expired main artifact per lane name, listed per lane-workflow run, never the repo-wide list', () => {
  const { discoverArtifacts } = require('../../scripts/lane-recording-import.js');
  const now = Date.parse('2026-11-09T12:00:00Z');
  const art = (id, name, created, over = {}) => ({ id, name, created_at: created, expired: false, workflow_run: { id: id * 10, head_branch: 'main' }, ...over });
  const runArtifacts = {
    101: [art(5, 'lane-shadow-demo-2026-11-08', '2026-11-09T06:00:00Z'), art(9, 'other-artifact', '2026-11-09T02:00:00Z')],
    102: [art(4, 'lane-shadow-demo-2026-11-08', '2026-11-09T05:00:00Z'), art(3, 'lane-recording-demo-2026-11-08', '2026-11-09T04:00:00Z', { expired: true })],
    103: [art(2, 'lane-recording-demo-2026-11-08', '2026-11-09T03:00:00Z', { workflow_run: { id: 1, head_branch: 'feature' } })],
    104: [art(1, 'lane-recording-old-2026-09-01', '2026-09-01T00:00:00Z')],
    105: [art(7, 'lane-recording-demo-2026-11-08', '2026-11-08T23:00:00Z')],
  };
  const calls = [];
  const ghApi = (p) => {
    calls.push(p);
    if (/\/actions\/workflows\//.test(p)) {
      const page = Number(/page=(\d+)/.exec(p.replace('per_page', ''))[1]);
      if (page > 1) return JSON.stringify({ workflow_runs: [] });
      return JSON.stringify({ workflow_runs: [101, 102, 104, 105].map((id) => ({ id, head_branch: 'main' })).concat([{ id: 103, head_branch: 'feature' }]) });
    }
    const m = /\/actions\/runs\/(\d+)\/artifacts/.exec(p);
    return JSON.stringify({ artifacts: runArtifacts[m[1]] || [] });
  };
  const got = discoverArtifacts({ repo: 'o/r', lookbackDays: 30, now: () => now, ghApi });
  assert.deepEqual(got.map((a) => a.id).sort(), [5, 7]);
  assert.match(calls[0], /^repos\/o\/r\/actions\/workflows\/opening-night-lane-live\.yml\/runs\?branch=main&created=%3E%3D2026-09-10&/);
  assert.ok(!calls.some((p) => /\/actions\/artifacts\?/.test(p)), 'the repo-wide artifact list truncates at per_page=100 and must not be used');
  assert.ok(!calls.some((p) => p.includes('/runs/103/')), 'a non-main run is never listed');
  assert.equal(calls.filter((p) => p.includes('/workflows/')).length, 1, 'a short page of runs stops paging');
});

test('every workflow that uploads a lane-recording-/lane-shadow- artifact is the one discovery lists', () => {
  const { LANE_WORKFLOW } = require('../../scripts/lane-recording-import.js');
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../.github/workflows');
  const uploaders = fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).filter((f) => {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    return /^\s*name:\s*['"]?lane-(recording|shadow)-\$\{\{/m.test(src);
  });
  assert.deepEqual(uploaders, [LANE_WORKFLOW]);
});

test('hardening: a manifest sha that is not 64 hex chars, or a symlinked page, is never read', async () => {
  // malformed sha in the manifest (would be a path component)
  const a = await makeArtifact({ nested: ['rec'] });
  const mf = path.join(a, 'rec', 'fetches.jsonl');
  fs.appendFileSync(mf, `${JSON.stringify({ t: 1, url: 'https://evil.example', status: 'ok', sha: '../../etc/passwd', bytes: 1 })}\n`);
  const root = tmp();
  const bad = imp.importRecording({ srcDir: a, root, ...base, candidates: cands(), meta: meta() });
  assert.equal(bad.status, 'error');
  assert.match(bad.detail, /malformed sha/);
  assert.deepEqual(fs.readdirSync(root), []);
  // a page that is a symlink counts as not stored, so its body is never followed
  const b = await makeArtifact({ nested: ['rec'] });
  const pages = path.join(b, 'rec', 'pages');
  const [first] = fs.readdirSync(pages);
  const outside = path.join(tmp(), 'outside.enc');
  fs.copyFileSync(path.join(pages, first), outside);
  fs.rmSync(path.join(pages, first));
  fs.symlinkSync(outside, path.join(pages, first));
  const r = imp.importRecording({ srcDir: b, root, ...base, candidates: cands(), meta: meta(2) });
  assert.equal(r.status, 'imported');
  assert.equal(r.pages, 1, 'the symlinked page was dropped, the plain one kept');
});

test('artifact names with path characters do not parse', () => {
  assert.equal(imp.parseArtifactName('lane-recording-../x-2026-11-08'), null);
  assert.equal(imp.parseArtifactName('lane-shadow-Demo_Show-2026-11-08'), null);
  assert.deepEqual(imp.parseArtifactName('lane-shadow-demo-show-2026-11-08'), { kind: 'shadow', show: 'demo-show', night: '2026-11-08' });
});

test('review fixes: a show of ".." is refused, the new night is not double counted, retention enforces the total budget', async () => {
  const a = await makeArtifact({ nested: ['rec'] });
  const root = tmp();
  const evil = imp.importRecording({ srcDir: a, root, ...base, show: '..', candidates: cands(), meta: meta() });
  assert.equal(evil.status, 'error');
  // measure the real stored size, then allow exactly that much: counting the staged copy twice would refuse it
  const probe = imp.importRecording({ srcDir: a, root: tmp(), ...base, candidates: cands(), meta: meta(3) });
  assert.equal(probe.status, 'imported');
  const fit = imp.importRecording({ srcDir: a, root: tmp(), ...base, candidates: cands(), meta: meta(4), maxTotalBytes: probe.storedBytes + 2000 });
  assert.equal(fit.status, 'imported', 'a night that fits the total budget once is imported');
  // two shows, over a tiny total budget: the oldest night across shows goes, the newest stays
  const r2 = tmp();
  for (const [show, night] of [['aaa', '2026-11-01'], ['bbb', '2026-11-08']]) {
    fs.mkdirSync(path.join(r2, show, night, 'shadow'), { recursive: true });
    fs.writeFileSync(path.join(r2, show, night, 'shadow', 'x.bin'), Buffer.alloc(500));
  }
  assert.deepEqual(imp.applyRetention(r2, 8, 700), ['aaa/2026-11-01']);
  assert.ok(fs.existsSync(path.join(r2, 'bbb', '2026-11-08')));
});

test('a recording written with another key version is refused, nothing is written (the loader would refuse it too)', async () => {
  const src = await makeArtifact();
  const f = path.join(src, '_temp', 'shadow', 'recording', 'fetches.jsonl');
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(`"keyVersion":${rec.KEY_VERSION}`, `"keyVersion":${rec.KEY_VERSION + 1}`));
  const root = tmp();
  const r = imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta() });
  assert.equal(r.status, 'error');
  assert.match(r.detail, /key version/);
  assert.equal(allFiles(root).length, 0);
});

test('BRO-7167: trimming before the import leaves room for the incoming night, so a full archive still imports', async () => {
  const { preImportTotalBytes } = require('../../scripts/lib/lane-recording-headroom.js');
  const src = await makeArtifact();
  const probe = tmp();
  const first = imp.importRecording({ srcDir: src, root: probe, ...base, candidates: cands(), meta: meta() });
  assert.equal(first.status, 'imported');
  const nightBytes = first.storedBytes;
  const root = tmp();
  for (const n of ['2026-11-01', '2026-11-02', '2026-11-03']) {
    fs.mkdirSync(path.join(root, 'old', n, 'shadow'), { recursive: true });
    fs.writeFileSync(path.join(root, 'old', n, 'shadow', 'blob'), Buffer.alloc(nightBytes * 4, 1));
  }
  const maxTotalBytes = imp.dirBytes(root) + nightBytes - 1; // one byte short of fitting the new night
  // Old behaviour: trim to the cap, then import -> refused (the production failure).
  imp.applyRetention(root, imp.KEEP_NIGHTS, maxTotalBytes);
  assert.equal(imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta(), maxTotalBytes }).status, 'over-budget');
  // New behaviour: trim to the cap minus the incoming room, then import -> imported.
  const target = preImportTotalBytes({ maxTotalBytes, maxNightBytes: nightBytes }, 1);
  assert.equal(target, maxTotalBytes - nightBytes);
  imp.applyRetention(root, imp.KEEP_NIGHTS, target);
  assert.equal(imp.importRecording({ srcDir: src, root, ...base, candidates: cands(), meta: meta(), maxTotalBytes }).status, 'imported');
});

test('BRO-7167: the headroom is bounded and the import script uses it', () => {
  const { preImportTotalBytes, MAX_INCOMING_NIGHTS } = require('../../scripts/lib/lane-recording-headroom.js');
  assert.equal(preImportTotalBytes({ maxTotalBytes: 1000, maxNightBytes: 10 }, 0), 1000);
  assert.equal(preImportTotalBytes({ maxTotalBytes: 1000, maxNightBytes: 10 }, 99), 1000 - 10 * MAX_INCOMING_NIGHTS);
  assert.equal(preImportTotalBytes({ maxTotalBytes: 5, maxNightBytes: 10 }, 1), 0);
  assert.equal(preImportTotalBytes({ maxTotalBytes: 1000, maxNightBytes: 10 }, [3, 50, 0]), 1000 - 13, 'each artifact reserves its own size, capped at a night');
  // BRO-8432: the script now plans the kept nights up front (planArchive) instead of trimming by a bounded headroom.
  assert.match(fs.readFileSync(fileURLToPath(new URL('../../scripts/lane-recording-import.js', import.meta.url)), 'utf8'), /planArchive\(\{/, 'the script plans the archive before downloading');
});

test('BRO-7167: an over-budget night older than every retained night is beyond retention (warn, not red)', async () => {
  const { isBeyondRetention } = require('../../scripts/lib/lane-recording-headroom');
  assert.equal(isBeyondRetention('2026-09-28', ['2026-10-30', '2026-11-08']), true);
  assert.equal(isBeyondRetention('2026-11-08', ['2026-10-30', '2026-11-08']), false, 'a night inside the kept range still fails loudly');
  assert.equal(isBeyondRetention('2026-09-28', []), false, 'an empty archive cannot call anything old');
});

test('BRO-7167: malformed night names never downgrade a failure to a warning', async () => {
  const { isBeyondRetention } = require('../../scripts/lib/lane-recording-headroom');
  assert.equal(isBeyondRetention('2026-09-28', ['tmp', '2026-99-99']), false, 'stray directories are ignored, leaving no kept night');
  assert.equal(isBeyondRetention('tmp', ['2026-10-30']), false);
  assert.equal(isBeyondRetention('2026-09-28', ['tmp', '2026-10-30']), true);
});

test('BRO-7167: only a total-budget refusal of a beyond-retention night is a warning; a per-night overrun stays red', async () => {
  const { isHarmlessOverBudget } = require('../../scripts/lib/lane-recording-headroom');
  const kept = ['2026-10-30'];
  assert.equal(isHarmlessOverBudget({ status: 'over-budget', detail: '106846388 bytes > 104857600 total' }, '2026-09-28', kept), true);
  assert.equal(isHarmlessOverBudget({ status: 'over-budget', detail: '12000000 bytes > 10485760 per night' }, '2026-09-28', kept), false);
  assert.equal(isHarmlessOverBudget({ status: 'over-budget', detail: 'x bytes > y total' }, '2026-11-08', kept), false);
  assert.equal(isHarmlessOverBudget({ status: 'error', detail: 'total' }, '2026-09-28', kept), false);
});

// ---- BRO-8432: plan the kept nights before importing ----
const MB = 1024 * 1024;
const night = (d) => `2026-${d}`;

test('BRO-8432: replay of the Dec 17 production run: every night fits, nothing is refused, fixture nights are kept', () => {
  const { planArchive, PINNED_NIGHTS } = require('../../scripts/lib/lane-recording-headroom.js');
  // the archive and the 22 artifacts of run 50112474698 (sizes rounded to the real ~24.3 MB recordings)
  const existing = [['blue-man-group-a-new-holiday-surprise-2026', '11-17'], ['now-you-see-me-live-2026', '11-16'], ['penelope-an-epic-new-musical-off-broadway-2026', '12-11'], ['a-view-from-the-bridge-off-broadway-2026', '12-13'], ['imitation-of-life-off-broadway-2026', '12-03'], ['hole-off-broadway-2026', '12-08'], ['imitation-of-life-off-broadway-2026', '12-09'], ['that-tap-dance-show-off-broadway-2026', '12-10']]
    .map(([show, d]) => ({ show, night: night(d), bytes: 24 * MB }));
  const incoming = [['the-very-gay-christmas-prince-off-broadway-2026', '12-16'], ['anthony-devito-jersey-boy-off-broadway-2026', '12-09'], ['divine-beyond-the-flamingos-off-broadway-2026', '12-08'], ['the-conversation-off-broadway-2026', '12-07'], ['maria-stuarda-off-broadway-2026', '12-06'], ['galileo-2026', '12-06'], ['kevin-off-broadway-2026', '12-05'], ['to-the-playground-off-broadway-2026', '12-04'], ['kilgallen-off-broadway-2026', '12-03'], ['sacrifices-the-musical-off-broadway-2026', '12-02'], ['diana-the-untold-and-untrue-story-off-broadway-2026', '12-02'], ['the-dead-1904-off-broadway-2026', '12-01'], ['inter-alia-2026', '12-01'], ['a-kidman-carol-off-broadway-2026', '11-30'], ['samson-et-dalila-off-broadway-2026', '11-27'], ['trilogies-triathlon-off-broadway-2026', '11-27'], ['its-a-wonderful-life-a-live-radio-play-2026', '11-23'], ['much-ado-about-nothing-2026', '11-19'], ['its-a-wonderful-life-a-live-radio-play-2026', '11-18']]
    .map(([show, d]) => ({ name: `lane-recording-${show}-${night(d)}`, show, night: night(d), bytes: 25.5 * MB }));
  const imp2 = imp;
  const plan = planArchive({ existing, incoming, maxTotalBytes: imp2.MAX_TOTAL_BYTES, maxNightBytes: imp2.MAX_NIGHT_BYTES, keepPerShow: imp2.KEEP_NIGHTS });
  assert.equal(plan.skip.length, 0, 'the 30-day window fits the archive');
  assert.equal(plan.evict.length, 0);
  assert.equal(plan.importNames.length, incoming.length);
  for (const p of PINNED_NIGHTS.filter((k) => k !== 'west-end-lives-of-others-2026/2026-10-29')) assert.ok(plan.keep.includes(p), p);
  // the old 150 MB cap: the planner keeps the newest nights and skips the rest instead of refusing them red
  const small = planArchive({ existing, incoming, maxTotalBytes: 150 * MB, maxNightBytes: 24 * MB, keepPerShow: 8 });
  assert.ok(small.skip.length > 0 && small.plannedBytes <= 150 * MB);
  assert.ok(small.keep.includes('inter-alia-2026/2026-12-01') && small.keep.includes('galileo-2026/2026-12-06'), 'pinned nights win over newer ones');
  assert.ok(small.keep.includes('the-very-gay-christmas-prince-off-broadway-2026/2026-12-16'), 'then the newest');
  assert.ok(small.evict.includes('blue-man-group-a-new-holiday-surprise-2026/2026-11-17'), 'older archived nights make room');
});

test('BRO-8432: planner keeps newest first, at most keepPerShow per show, and never plans over the budget', () => {
  const { planArchive } = require('../../scripts/lib/lane-recording-headroom.js');
  const inc = (show, d, bytes = 10) => ({ name: `${show}-${d}`, show, night: night(d), bytes });
  const plan = planArchive({ existing: [{ show: 'old', night: night('11-01'), bytes: 10 }], incoming: [inc('a', '12-03'), inc('a', '12-02'), inc('a', '12-01'), inc('b', '11-20')], maxTotalBytes: 30, maxNightBytes: 10, keepPerShow: 2, pinned: [] });
  assert.deepEqual(plan.importNames.sort(), ['a-12-02', 'a-12-03', 'b-11-20']);
  assert.deepEqual(plan.skip.map((s) => s.name), ['a-12-01'], 'third night of one show is over keepPerShow');
  assert.deepEqual(plan.evict, ['old/2026-11-01'], 'the oldest archived night makes room');
  assert.ok(plan.plannedBytes <= 30);
  const est = planArchive({ incoming: [inc('a', '12-03', 999)], maxTotalBytes: 30, maxNightBytes: 10, keepPerShow: 8, pinned: [] });
  assert.equal(est.plannedBytes, 10, 'an artifact estimate is capped at one night');
});

test('BRO-8432: retention never removes a pinned night, even when it is the oldest and over keep', () => {
  const root = tmp();
  for (const [show, n] of [['fix', '2026-10-01'], ['fix', '2026-11-01'], ['fix', '2026-11-02'], ['new', '2026-12-01']]) {
    fs.mkdirSync(path.join(root, show, n, 'recording'), { recursive: true });
    fs.writeFileSync(path.join(root, show, n, 'recording', 'x.bin'), Buffer.alloc(500));
  }
  const removed = imp.applyRetention(root, 1, 1200, ['fix/2026-10-01']);
  assert.deepEqual(removed, ['fix/2026-11-01', 'fix/2026-11-02'], 'keep-per-show, then the total, trim only unpinned nights');
  assert.ok(fs.existsSync(path.join(root, 'fix', '2026-10-01')), 'pinned stays');
  assert.ok(fs.existsSync(path.join(root, 'new', '2026-12-01')));
  assert.equal(imp.dirBytes(root), 1000);
});

test('BRO-8432: every pinned night names a fixture module that exists', () => {
  const { PINNED_NIGHTS } = require('../../scripts/lib/lane-recording-headroom.js');
  for (const k of PINNED_NIGHTS) {
    const [show, n] = k.split('/');
    assert.match(n, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(fs.existsSync(fileURLToPath(new URL(`../../scripts/lib/lane-recorded-nights/${show}.js`, import.meta.url))), `${show}.js fixture`);
  }
});

test('BRO-8432 review: a replacement artifact is not double counted, pins are kept over budget, and policy is newest-first', () => {
  const { planArchive } = require('../../scripts/lib/lane-recording-headroom.js');
  const base8 = { maxNightBytes: 10, keepPerShow: 8 };
  // archived recording (10) + shadow (2) for x; a new recording artifact replaces the recording, the shadow stays: 12, not 22
  const rep = planArchive({ ...base8, maxTotalBytes: 12, pinned: [], existing: [{ show: 'x', night: night('12-01'), kind: 'recording', bytes: 10 }, { show: 'x', night: night('12-01'), kind: 'shadow', bytes: 2 }], incoming: [{ name: 'x-rec', show: 'x', night: night('12-01'), kind: 'recording', bytes: 10 }] });
  assert.deepEqual(rep.importNames, ['x-rec']);
  assert.deepEqual(rep.evict, []);
  assert.equal(rep.plannedBytes, 12);
  // two pins over the budget are both kept (retention never removes a pin either)
  const pins = planArchive({ ...base8, maxTotalBytes: 5, pinned: ['p/2026-10-01', 'q/2026-10-02'], existing: [{ show: 'p', night: '2026-10-01', bytes: 10 }, { show: 'q', night: '2026-10-02', bytes: 10 }] });
  assert.deepEqual(pins.evict, []);
  // newest-first: a big newer night that does not fit keeps every older night out too (retention drops oldest first)
  const rec2 = planArchive({ ...base8, maxTotalBytes: 15, pinned: [], incoming: [{ name: 'n1', show: 'a', night: night('12-03'), bytes: 10 }, { name: 'n2', show: 'b', night: night('12-02'), bytes: 10 }, { name: 'n3', show: 'c', night: night('12-01'), bytes: 2 }] });
  assert.deepEqual(rec2.importNames, ['n1']);
  assert.deepEqual(rec2.skip.map((x) => x.name), ['n2', 'n3']);
});

test('BRO-8432 review: a failed download never costs an archived night; a full archive still imports a planned night', async () => {
  const work = tmp();
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  const art = await makeArtifact({ nested: ['recording'] });
  const zip = path.join(work, 'a.zip');
  assert.equal(spawnSync('zip', ['-qr', zip, '.'], { cwd: art }).status, 0, 'zip is installed');
  const now = new Date().toISOString();
  const row = (id, name) => ({ id, name, expired: false, created_at: now, size_in_bytes: 1500, workflow_run: { id: 1, head_branch: 'main' } });
  const runs = JSON.stringify({ workflow_runs: [{ id: 1, head_branch: 'main' }] });
  const arts = JSON.stringify({ artifacts: [row(11, 'lane-recording-newer-2026-12-10'), row(12, 'lane-recording-broken-2026-12-09')] });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash\ncase "$2" in\n *actions/workflows/*) echo '${runs}';;\n *actions/runs/1/artifacts*) echo '${arts}';;\n *artifacts/11/zip) cat '${zip}';;\n *) exit 1;;\nesac\n`, { mode: 0o755 });
  const root = tmp();
  for (const n of ['2026-11-01', '2026-11-02']) {
    fs.mkdirSync(path.join(root, 'old', n, 'recording'), { recursive: true });
    fs.writeFileSync(path.join(root, 'old', n, 'recording', 'blob'), Buffer.alloc(1500, 1));
  }
  // 3000 archived + the ~0.8 KB imported night is over the 3500 cap: the import must still run (no over-budget refusal),
  // and retention then drops exactly the oldest night
  const r = spawnSync(process.execPath, ['scripts/lane-recording-import.js', `--archive=${root}`, '--discover'], { encoding: 'utf8', env: { ...ENV, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'x/y', LANE_IMPORT_TEST_MAX_TOTAL_BYTES: '3500' } });
  assert.equal(r.status, 1, 'the failed download is red: ' + r.stdout + r.stderr);
  assert.match(r.stdout, /imported newer 2026-12-10 recording/, 'the archive was full, the planned night still imported');
  assert.doesNotMatch(r.stdout, /over-budget/);
  assert.ok(fs.existsSync(path.join(root, 'old', '2026-11-02')), 'the night that still fits is kept');
  assert.ok(!fs.existsSync(path.join(root, 'old', '2026-11-01')), 'retention removed only the oldest');
  assert.ok(fs.existsSync(path.join(root, 'newer', '2026-12-10')));
  assert.ok(imp.dirBytes(root) <= 3500, 'retention trims to the cap after importing');
});

test('BRO-8432 skeptic: stale *.importing dirs from a crashed run are not counted, not nights, and are cleaned up', async () => {
  const work = tmp();
  const bin = path.join(work, 'bin');
  fs.mkdirSync(bin);
  const art = await makeArtifact({ nested: ['recording'] });
  const zip = path.join(work, 'a.zip');
  assert.equal(spawnSync('zip', ['-qr', zip, '.'], { cwd: art }).status, 0, 'zip is installed');
  const now = new Date().toISOString();
  const row = (id, name) => ({ id, name, expired: false, created_at: now, size_in_bytes: 1500, workflow_run: { id: 1, head_branch: 'main' } });
  const runs = JSON.stringify({ workflow_runs: [{ id: 1, head_branch: 'main' }] });
  const arts = JSON.stringify({ artifacts: [row(11, 'lane-recording-newer-2026-12-10'), row(12, 'lane-recording-broken-2026-12-09')] });
  fs.writeFileSync(path.join(bin, 'gh'), `#!/bin/bash\ncase "$2" in\n *actions/workflows/*) echo '${runs}';;\n *actions/runs/1/artifacts*) echo '${arts}';;\n *artifacts/11/zip) cat '${zip}';;\n *) exit 1;;\nesac\n`, { mode: 0o755 });
  const root = tmp();
  for (const n of ['2026-11-01', '2026-11-02']) {
    fs.mkdirSync(path.join(root, 'old', n, 'recording'), { recursive: true });
    fs.writeFileSync(path.join(root, 'old', n, 'recording', 'blob'), Buffer.alloc(1500, 1));
  }
  // crash leftovers, each bigger than the whole cap: counting them would refuse the import or trim real nights
  fs.mkdirSync(path.join(root, 'old', '2026-11-03.importing', 'recording'), { recursive: true });
  fs.writeFileSync(path.join(root, 'old', '2026-11-03.importing', 'recording', 'blob'), Buffer.alloc(5000, 1));
  fs.mkdirSync(path.join(root, 'old', '2026-11-02', 'shadow.importing'), { recursive: true });
  fs.writeFileSync(path.join(root, 'old', '2026-11-02', 'shadow.importing', 'blob'), Buffer.alloc(5000, 1));
  // 3000 archived + the ~0.8 KB imported night is over the 3500 cap: the import must still run (no over-budget refusal),
  // and retention then drops exactly the oldest night
  const r = spawnSync(process.execPath, ['scripts/lane-recording-import.js', `--archive=${root}`, '--discover'], { encoding: 'utf8', env: { ...ENV, PATH: `${bin}:${process.env.PATH}`, GITHUB_REPOSITORY: 'x/y', LANE_IMPORT_TEST_MAX_TOTAL_BYTES: '3500' } });
  assert.equal(r.status, 1, 'the failed download is red: ' + r.stdout + r.stderr);
  assert.match(r.stdout, /imported newer 2026-12-10 recording/, 'the archive was full, the planned night still imported');
  assert.doesNotMatch(r.stdout, /over-budget/);
  assert.ok(fs.existsSync(path.join(root, 'old', '2026-11-02')), 'the night that still fits is kept');
  assert.ok(!fs.existsSync(path.join(root, 'old', '2026-11-01')), 'retention removed only the oldest');
  assert.ok(fs.existsSync(path.join(root, 'newer', '2026-12-10')));
  assert.ok(imp.dirBytes(root) <= 3500, 'retention trims to the cap after importing');
  assert.ok(!fs.existsSync(path.join(root, 'old', '2026-11-03.importing')), 'a stale staging night is removed');
  assert.ok(!fs.existsSync(path.join(root, 'old', '2026-11-02', 'shadow.importing')), 'a stale staging kind is removed');
});

test('BRO-8432 review: plan tie order is the reverse of retention removal order (same night, two shows)', () => {
  const { planArchive } = require('../../scripts/lib/lane-recording-headroom.js');
  const root = tmp();
  for (const show of ['aaa', 'bbb']) {
    fs.mkdirSync(path.join(root, show, '2026-12-01', 'recording'), { recursive: true });
    fs.writeFileSync(path.join(root, show, '2026-12-01', 'recording', 'b'), Buffer.alloc(10));
  }
  const plan = planArchive({ existing: [{ show: 'aaa', night: '2026-12-01', bytes: 10 }, { show: 'bbb', night: '2026-12-01', bytes: 10 }], maxTotalBytes: 15, maxNightBytes: 10, keepPerShow: 8, pinned: [] });
  const removed = imp.applyRetention(root, 8, 15);
  assert.deepEqual(plan.evict, removed, 'retention removes exactly what the plan left out');
});

test('BRO-8432: every fixture built from an archived recording has its night pinned, so retention cannot drop it', () => {
  const { PINNED_NIGHTS } = require('../../scripts/lib/lane-recording-headroom.js');
  const dir = fileURLToPath(new URL('../../scripts/lib/lane-recorded-nights/', import.meta.url));
  const pinnedShows = new Set(PINNED_NIGHTS.map((k) => k.split('/')[0]));
  const missing = fs.readdirSync(dir)
    .filter((f) => f.endsWith('.js') && !['index.js', 'recording-import.js', 'recording-night.js'].includes(f))
    .filter((f) => /lane-recordings/.test(fs.readFileSync(path.join(dir, f), 'utf8')))
    .map((f) => f.replace(/\.js$/, ''))
    .filter((show) => !pinnedShows.has(show));
  assert.deepEqual(missing, [], 'add the night to PINNED_NIGHTS in scripts/lib/lane-recording-headroom.js');
});
