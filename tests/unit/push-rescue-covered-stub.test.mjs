import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { coveredBySibling, replayPlan, prunable, rescueRefName, SIBLING_WHY } = require('../../scripts/lib/push-rescue.js');

const url = 'https://example.com/reviews/a-show';
const stub = { showId: 's', outletId: 'o', criticName: 'Unknown', url, contentTier: 'stub', originalScore: '4/5', source: 'x', ingestOrigin: 'a', ingestOriginBy: 'b' };
const full = { ...stub, criticName: 'Jane Critic', fullText: 'words '.repeat(300), contentTier: 'complete', assignedScore: 74, source: 'y', ingestOrigin: 'c', ingestOriginBy: 'd' };
const j = JSON.stringify;
// The gate's liveness check reads shows.json; stand in for it.
const isLive = (d) => !d.duplicateOf && !d.wrongShow && !d.wrongProduction;
const covered = (raw, mains) => !!coveredBySibling(raw, mains.map((m) => ({ name: 's/o--jane-critic.json', raw: m })), 's', { isLive });

test('a textless placeholder stub main holds under the byline is covered (BRO-10131)', () => {
  assert.equal(covered(j(stub), [j(full)]), true);
});

test('anything the stub holds that main lacks keeps it', () => {
  assert.equal(covered(j({ ...stub, dtliExcerpt: 'only here' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, originalScore: '2/5' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, url: `${url}-2` }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, fullText: 'some text' }), [j(full)]), false);
  assert.equal(covered(j({ ...stub, criticName: 'Other Person' }), [j(full)]), false);
  assert.equal(covered(j(stub), [j({ ...full, fullText: '' })]), false);
  assert.equal(covered(j(stub), [j({ ...full, wrongShow: true })]), false);
});

test('same article matches across http/https and www, as the gate matches it', () => {
  assert.equal(covered(j({ ...stub, url: 'http://www.example.com/reviews/a-show' }), [j(full)]), true);
});

test('a sibling the gate would not count as an owner covers nothing', () => {
  assert.equal(covered(j(stub), [j({ ...full, criticName: 'Unknown' })]), false);
  assert.equal(covered(j(stub), [j({ ...full, duplicateOf: 'x.json' })]), false);
  assert.equal(covered(j({ ...stub, wrongProduction: true }), [j({ ...full, wrongProduction: true })]), false);
});

test('a URL the gate would not treat as one article covers nothing', () => {
  const bad = 'https://example.com/undefined';
  assert.equal(covered(j({ ...stub, url: bad }), [j({ ...full, url: bad })]), false);
});

test('replayPlan skips a covered stub instead of restoring it', () => {
  const plan = replayPlan({ adds: ['s/o--unknown.json'], mainBlob: new Map(), touchedOnMain: new Set(), rescueBlob: new Map(), covered: () => ({ path: 's/o--jane-critic.json', blob: 'abc' }) });
  assert.deepEqual(plan.restore, []);
  assert.equal(plan.skipped[0].why, SIBLING_WHY);
  assert.equal(plan.keepForHuman, false);
  // The branch goes only while the sibling it relied on is still that same file on main.
  const m = { refs: [{ ref: 'r', restored: [], ...plan }] };
  assert.equal(prunable(m, () => 'abc').length, 1);
  assert.equal(prunable(m, () => 'changed').length, 0);
  assert.equal(prunable(m, () => null).length, 0, 'sibling removed');
});

test('the real replay command skips the covered stub, restores the rest and lets the branch go', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rescue-stub-'));
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_|PUSH_|GITHUB_)/.test(k))),
    GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  };
  const git = (cwd, ...a) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }).trim();
  const show = 'zz-rescue-fixture-show-2026';
  const put = (cwd, name, data) => { fs.mkdirSync(path.join(cwd, show), { recursive: true }); fs.writeFileSync(path.join(cwd, show, name), JSON.stringify(data, null, 2)); };
  const replay = (extra = {}) => {
    const manifest = path.join(dir, 'manifest.json');
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../../scripts/lib/push-rescue.js', import.meta.url)), 'replay', `--manifest=${manifest}`], { cwd: path.join(dir, 'work'), env: { ...env, ...extra }, encoding: 'utf8', timeout: 90000 });
    assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
    return JSON.parse(fs.readFileSync(manifest, 'utf8')).refs[0];
  };
  try {
    const origin = path.join(dir, 'origin.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    for (const [k, v] of [['gc.auto', '0'], ['maintenance.auto', 'false'], ['receive.autogc', 'false'], ['uploadpack.allowAnySHA1InWant', 'true']]) git(origin, 'config', k, v);
    git(dir, 'clone', '-q', `file://${origin}`, 'work');
    const work = path.join(dir, 'work');
    put(work, 'o--jane-critic.json', { ...full, showId: show });
    git(work, 'add', '-A'); git(work, 'commit', '-qm', 'base'); git(work, 'push', '-q', 'origin', 'HEAD:main');
    const base = git(work, 'rev-parse', 'HEAD');
    put(work, 'o--unknown.json', { ...stub, showId: show });
    put(work, 'p--new-critic.json', { ...full, showId: show, outletId: 'p', criticName: 'New Critic', url: `${url}-other` });
    git(work, 'add', '-A'); git(work, 'commit', '-qm', 'rescued');
    git(work, 'push', '-q', 'origin', `HEAD:refs/heads/${rescueRefName({ now: Date.now(), runId: '1', base })}`);
    git(work, 'reset', '-q', '--hard', base);

    const ref = replay();
    assert.deepEqual(ref.skipped.map((x) => [x.path, x.why]), [[`${show}/o--unknown.json`, SIBLING_WHY]]);
    assert.deepEqual(ref.skipped[0].sibling, { path: `${show}/o--jane-critic.json`, blob: git(work, 'rev-parse', `${base}:${show}/o--jane-critic.json`) });
    assert.deepEqual(ref.restored, [`${show}/p--new-critic.json`]);
    assert.ok(!ref.keepForHuman);
    assert.equal(fs.existsSync(path.join(work, show, 'o--unknown.json')), false);

    git(work, 'clean', '-fdq');
    const off = replay({ PUSH_RESCUE_AUTO_SETTLE_DISABLE: '1' });
    assert.deepEqual(off.skipped, [], 'the kill switch turns the rule off');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
