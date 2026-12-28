// GitHub jobs install a fixed Claude CLI. On Dec 24 the workers moved to Claude 5.6, but the pinned
// CLI (2.1.292) predates it: `--model opus` quietly ran 5.5 in the overnight reviewer (BRO-9938).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const models = createRequire(import.meta.url)('../../scripts/lib/models.js');

// A Claude CLI version known to support each worker model. Switching DISPATCH_*? Add the new id here, then
// raise the pins this test names. Source: docs/cloud-model-default-runbook.md.
const FIRST_CLI = {
  'claude-sonnet-5-5': '2.1.292', // rollback target
  'claude-opus-5-5': '2.1.292',
  'claude-sonnet-5-6': '2.1.354',
  'claude-opus-5-6': '2.1.354',
};

const older = (a, b) => a.localeCompare(b, 'en', { numeric: true }) < 0;

export function pinProblems(files, needed) {
  const out = [];
  let installs = 0;
  for (const [name, text] of Object.entries(files)) {
    for (const [, v] of text.replace(/^\s*#.*$/gm, '').matchAll(/@anthropic-ai\/claude-code(?:@([\w.-]+))?/g)) {
      installs += 1;
      if (!v || !/^\d+\.\d+\.\d+$/.test(v)) out.push(`${name}: pin an exact Claude CLI version (found "${v || 'none'}")`);
      else if (older(v, needed)) out.push(`${name}: Claude CLI ${v} does not know the worker models, needs ${needed}+`);
    }
  }
  return { problems: out, installs };
}

function neededVersion() {
  return [models.DISPATCH_SONNET, models.DISPATCH_OPUS].map((id) => {
    assert.ok(FIRST_CLI[id], `${id} has no entry in FIRST_CLI: find a Claude CLI version that supports it`);
    return FIRST_CLI[id];
  }).reduce((a, b) => (older(a, b) ? b : a));
}

test('every workflow installs a Claude CLI that knows the worker models', () => {
  const dir = path.join(ROOT, '.github/workflows');
  const files = Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  const { problems, installs } = pinProblems(files, neededVersion());
  assert.ok(installs >= 2);
  for (const f of ['codex-runner.yml', 'codex-pr-lander.yml']) {
    assert.equal(pinProblems({ [f]: files[f] ?? '' }, '0.0.0').installs, 1, `${f} no longer installs the Claude CLI: did the install move?`);
  }
  assert.deepEqual(problems, []);
});

test('an old, floating or missing version is caught', () => {
  const p = (v) => pinProblems({ w: `npm i -g @anthropic-ai/claude-code${v}` }, '2.1.354').problems.length;
  assert.equal(p('@2.1.292'), 1);
  assert.equal(p('@latest'), 1);
  assert.equal(p(''), 1);
  assert.equal(p('@2.1.354'), 0);
  assert.equal(p('@2.2.0'), 0);
  assert.equal(p('@2.1.1000'), 0);
  assert.equal(pinProblems({ w: '  # @anthropic-ai/claude-code@2.1.1' }, '2.1.354').installs, 0, 'comments do not count');
});
