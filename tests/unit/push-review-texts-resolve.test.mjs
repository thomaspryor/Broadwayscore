// BRO-6941: a stale writer's rewrite of a file another writer deleted must not
// resurrect it. Requires the real resolver (scripts/lib/resolve-modify-delete.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolveModifyDelete } = require('../../scripts/lib/resolve-modify-delete.js');
const rev = (o) => JSON.stringify({ outlet: 'x', ...o });

test('stale rewrite with same fullText keeps the deletion', () => {
  const base = rev({ fullText: 'Long review body.', rejectedBy: null });
  const ours = rev({ fullText: 'Long review body.', rejectedBy: 'ensemble-scoreability-check' });
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: ours }), 'delete');
});

test('real fullText change keeps the workflow copy', () => {
  const base = rev({ fullText: 'short' });
  const ours = rev({ fullText: 'a much longer re-fetched body' });
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: ours }), 'keep');
});

test('empty or invalid workflow copy is deleted', () => {
  const base = rev({ fullText: 'body' });
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: rev({ fullText: '' }) }), 'delete');
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: '{not json' }), 'delete');
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: null }), 'delete');
});

test('record without fullText on either side is left to the action (skip)', () => {
  assert.equal(resolveModifyDelete({ baseRaw: '{"blocked":["a"]}', oursRaw: '{"blocked":["a","b"]}' }), 'skip');
  assert.equal(resolveModifyDelete({ baseRaw: '[]', oursRaw: '[{"x":1}]' }), 'skip');
});

test('_recreatedAfterDelete stamp keeps the workflow copy even with unchanged text', () => {
  const base = rev({ fullText: 'body' });
  const ours = rev({ fullText: 'body', _recreatedAfterDelete: { fixId: 'f', at: 't' } });
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: ours }), 'keep');
});

test('whitespace-only fullText differences do not count as a content change', () => {
  assert.equal(resolveModifyDelete({ baseRaw: rev({ fullText: 'a  b\n' }), oursRaw: rev({ fullText: 'a b' }) }), 'delete');
});

test('missing base with real text keeps workflow copy', () => {
  assert.equal(resolveModifyDelete({ baseRaw: null, oursRaw: rev({ fullText: 'new' }) }), 'keep');
});

// ---- End-to-end: the real action script against a local bare origin ----
const yaml = require('js-yaml');
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const action = yaml.load(fs.readFileSync(path.join(ROOT, '.github/actions/push-review-texts/action.yml'), 'utf8'));
const SCRIPT = action.runs.steps.find((s) => s.id === 'push').run.split('\n').filter((l) => !l.includes('opening-night-lease.js')).join('\n');
const TOKEN = 'test-token';
const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|COMMON_DIR|PREFIX)$/.test(k)));
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: CLEAN_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

for (const committed of [false, true]) test(`e2e: stale writer rewriting a file upstream deleted does not resurrect it (${committed ? 'push-loop rebase' : 'autostash pop'})`, { timeout: 180000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-rt-resolve-'));
  try {
    const origin = path.join(tmp, 'origin.git');
    const ws = path.join(tmp, 'ws');
    const rt = path.join(ws, 'data', 'review-texts');
    fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(ws, 'scripts'));
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = path.join(tmp, 'seed');
    git(tmp, 'clone', '-q', origin, seed);
    git(seed, 'config', 'user.email', 't@t'); git(seed, 'config', 'user.name', 't');
    const dir = path.join(seed, 'show-a');
    fs.mkdirSync(dir);
    const body = (o) => JSON.stringify({ outlet: 'o', criticName: 'c', fullText: 'Same review body text.', ...o }, null, 2) + '\n';
    fs.writeFileSync(path.join(dir, 'doomed.json'), body({ rejectedBy: null }));
    fs.writeFileSync(path.join(dir, 'real-change.json'), body({}));
    fs.writeFileSync(path.join(dir, 'other.json'), body({ n: 1 }));
    fs.writeFileSync(path.join(dir, 'spaced name.json'), body({ rejectedBy: null }));
    fs.writeFileSync(path.join(dir, '_blocklist.json'), '{"blocked":["a"]}\n');
    git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'base'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
    git(tmp, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, rt);
    git(rt, 'config', 'user.email', 't@t'); git(rt, 'config', 'user.name', 't');

    // Writer A (fix plan) deletes both files and pushes.
    git(seed, 'rm', '-q', 'show-a/doomed.json', 'show-a/real-change.json', 'show-a/spaced name.json', 'show-a/_blocklist.json');
    git(seed, 'commit', '-qm', 'approved fix: delete'); git(seed, 'push', '-q', 'origin', 'HEAD:main');

    // Stale writer B rewrites them from its pre-delete checkout.
    const d = path.join(rt, 'show-a');
    fs.writeFileSync(path.join(d, 'doomed.json'), body({ rejectedBy: 'ensemble-scoreability-check' }));
    fs.writeFileSync(path.join(d, 'real-change.json'), body({ fullText: 'A genuinely re-fetched, different body.' }));
    fs.writeFileSync(path.join(d, 'other.json'), body({ n: 2 }));
    fs.writeFileSync(path.join(d, 'spaced name.json'), body({ rejectedBy: 'ensemble-scoreability-check' }));
    fs.writeFileSync(path.join(d, '_blocklist.json'), '{"blocked":["a","b"]}\n');
    if (committed) { git(rt, 'add', '-A'); git(rt, 'commit', '-qm', 'stale rewrite'); }

    const out = path.join(tmp, 'gh-output');
    fs.writeFileSync(out, '');
    // BRO-7948: keep this run out of the job's shared RUNNER_TEMP.
    const runnerTemp = path.join(tmp, 'runner-temp');
    fs.mkdirSync(runnerTemp);
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', SCRIPT], {
      cwd: rt, encoding: 'utf8', timeout: 170000,
      env: {
        ...CLEAN_ENV, GITHUB_WORKSPACE: ws, GITHUB_OUTPUT: out, RUNNER_TEMP: runnerTemp, REVIEW_TEXTS_TOKEN: TOKEN, COMMIT_MSG: 'data: stale rewrite',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
        GIT_CONFIG_VALUE_0: `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git`,
      },
    });
    assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-3000));
    const tree = git(origin, 'ls-tree', '-r', '--name-only', 'main');
    assert.doesNotMatch(tree, /show-a\/doomed\.json/, 'stale rewrite must not resurrect the deleted file');
    assert.match(tree, /show-a\/real-change\.json/, 'a real content change is kept');
    assert.match(tree, /show-a\/other\.json/);
    assert.doesNotMatch(tree, /spaced name\.json/, 'paths with spaces are handled');
    assert.match(tree, /show-a\/_blocklist\.json/, 'sidecar edits are never dropped by the review resolver');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

// BRO-8648: the mirror race. THIS workflow renamed/deleted a file while upstream
// (LLM ensemble scoring) rewrote it with scores only. Before the fix the scored
// copy survived next to the renamed one (Great Comet guardian--unknown.json +
// guardian--arifa-akbar.json, one url, both scored).
test('modifyDeleteKind reads which side deleted from the unmerged stages', () => {
  const { modifyDeleteKind } = require('../../scripts/lib/resolve-modify-delete.js');
  assert.equal(modifyDeleteKind(new Set(['1', '3'])), 'upstream-deleted');
  assert.equal(modifyDeleteKind(new Set(['1', '2'])), 'workflow-deleted');
  assert.equal(modifyDeleteKind(new Set(['1', '2', '3'])), null);
  assert.equal(modifyDeleteKind(new Set(['2', '3'])), null);
  assert.equal(modifyDeleteKind(new Set(['2'])), null);
});

for (const committed of [false, true]) test(`e2e: upstream score-only rewrite of a file this workflow renamed away does not resurrect it (${committed ? 'push-loop rebase' : 'autostash pop'})`, { timeout: 180000 }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-rt-resolve-mirror-'));
  try {
    const origin = path.join(tmp, 'origin.git');
    const ws = path.join(tmp, 'ws');
    const rt = path.join(ws, 'data', 'review-texts');
    fs.mkdirSync(path.join(ws, 'data'), { recursive: true });
    fs.symlinkSync(path.join(ROOT, 'scripts'), path.join(ws, 'scripts'));
    git(tmp, 'init', '-q', '--bare', '-b', 'main', origin);
    const seed = path.join(tmp, 'seed');
    git(tmp, 'clone', '-q', origin, seed);
    git(seed, 'config', 'user.email', 't@t'); git(seed, 'config', 'user.name', 't');
    const dir = path.join(seed, 'show-a');
    fs.mkdirSync(dir);
    const body = (o) => JSON.stringify({ outlet: 'o', criticName: 'Unknown', url: 'https://example.com/2024/dec/17/r', fullText: 'Same review body text.', ...o }, null, 2) + '\n';
    fs.writeFileSync(path.join(dir, 'guardian--unknown.json'), body({}));
    fs.writeFileSync(path.join(dir, 'refetched.json'), body({}));
    git(seed, 'add', '-A'); git(seed, 'commit', '-qm', 'base'); git(seed, 'push', '-q', 'origin', 'HEAD:main');
    git(tmp, 'clone', '-q', '--depth', '1', '--branch', 'main', `file://${origin}`, rt);
    git(rt, 'config', 'user.email', 't@t'); git(rt, 'config', 'user.name', 't');

    // Upstream writer (scoring) adds scores to one file and re-fetches the other's text, and pushes first.
    fs.writeFileSync(path.join(dir, 'guardian--unknown.json'), body({ assignedScore: 75, llmScore: { score: 75 } }));
    fs.writeFileSync(path.join(dir, 'refetched.json'), body({ fullText: 'A genuinely re-fetched, different body.' }));
    git(seed, 'commit', '-qam', 'scoring'); git(seed, 'push', '-q', 'origin', 'HEAD:main');

    // This workflow (approved fix) renames one away and deletes the other, from its older checkout.
    const d = path.join(rt, 'show-a');
    fs.renameSync(path.join(d, 'guardian--unknown.json'), path.join(d, 'guardian--arifa-akbar.json'));
    fs.writeFileSync(path.join(d, 'guardian--arifa-akbar.json'), body({ criticName: 'Arifa Akbar' }));
    fs.rmSync(path.join(d, 'refetched.json'));
    if (committed) { git(rt, 'add', '-A'); git(rt, 'commit', '-qm', 'approved fix: rename'); }

    const out = path.join(tmp, 'gh-output');
    fs.writeFileSync(out, '');
    const runnerTemp = path.join(tmp, 'runner-temp');
    fs.mkdirSync(runnerTemp);
    const r = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', SCRIPT], {
      cwd: rt, encoding: 'utf8', timeout: 170000,
      env: {
        ...CLEAN_ENV, GITHUB_WORKSPACE: ws, GITHUB_OUTPUT: out, RUNNER_TEMP: runnerTemp, REVIEW_TEXTS_TOKEN: TOKEN, COMMIT_MSG: 'data: approved fix',
        GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.file://${origin}.insteadOf`,
        GIT_CONFIG_VALUE_0: `https://x-access-token:${TOKEN}@github.com/thomaspryor/broadway-review-texts.git`,
      },
    });
    assert.equal(r.status, 0, r.stdout.slice(-3000) + r.stderr.slice(-3000));
    const tree = git(origin, 'ls-tree', '-r', '--name-only', 'main');
    assert.doesNotMatch(tree, /show-a\/guardian--unknown\.json/, 'a score-only upstream rewrite must not resurrect a file this workflow renamed away');
    assert.match(tree, /show-a\/guardian--arifa-akbar\.json/, 'the rename target lands');
    assert.match(tree, /show-a\/refetched\.json/, 'an upstream real content change is kept');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('mirror case: an upstream human override (score, note, manual clear) keeps the upstream copy; scores alone do not', () => {
  const { upstreamAddedHumanOverride, resolveModifyDelete } = require('../../scripts/lib/resolve-modify-delete.js');
  const base = rev({ fullText: 'Body.' });
  assert.equal(upstreamAddedHumanOverride({ baseRaw: base, upstreamRaw: rev({ fullText: 'Body.', humanReviewScore: 70 }) }), true);
  assert.equal(upstreamAddedHumanOverride({ baseRaw: base, upstreamRaw: rev({ fullText: 'Body.', wrongProductionManualClear: true }) }), true);
  assert.equal(upstreamAddedHumanOverride({ baseRaw: base, upstreamRaw: rev({ fullText: 'Body.', assignedScore: 75, llmScore: { score: 75 } }) }), false);
  assert.equal(upstreamAddedHumanOverride({ baseRaw: rev({ fullText: 'Body.', humanReviewScore: 70 }), upstreamRaw: rev({ fullText: 'Body.', humanReviewScore: 70, assignedScore: 75 }) }), false, 'an override already in base is not new');
  assert.equal(upstreamAddedHumanOverride({ baseRaw: base, upstreamRaw: '{bad' }), false);
  // Mirror inputs through the shared rule: whitespace-only upstream text change still deletes.
  assert.equal(resolveModifyDelete({ baseRaw: base, oursRaw: rev({ fullText: '  Body. ' }) }), 'delete');
});

test('a hidden review with its text parked in wrongFullText is a review: a move away from its page stands (BRO-10305)', () => {
  const parked = (over = {}) => JSON.stringify({ showId: 'a', fullText: null, wrongFullText: 'The band plays with real bite.', ...over });
  assert.equal(resolveModifyDelete({ baseRaw: parked(), oursRaw: parked({ wrongProduction: true }) }), 'delete');
  assert.equal(resolveModifyDelete({ baseRaw: parked(), oursRaw: parked({ wrongFullText: 'Another article.' }) }), 'keep');
});
