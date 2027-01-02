// BRO-5866: a run-script action's flags must reach the script.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { runScriptArgs } = require('./run-script-args.js');

test('string args pass through, sanitized', () => {
  assert.deepEqual(runScriptArgs({ args: '--show=x --apply' }), { ok: true, args: '--show=x --apply', argv: ['--show=x', '--apply'] });
  assert.deepEqual(runScriptArgs({ args: '--apply; rm -rf x' }), { ok: true, args: '--apply rm -rf x', argv: ['--apply', 'rm', '-rf', 'x'] });
});

test('an arguments array is used, not dropped (the BRO-5866 dry run)', () => {
  assert.deepEqual(runScriptArgs({ arguments: ['--apply'] }), { ok: true, args: '--apply', argv: ['--apply'] });
  assert.deepEqual(runScriptArgs({ args: ['--show', 'the-heart-off-broadway-2026'] }), { ok: true, args: '--show the-heart-off-broadway-2026', argv: ['--show', 'the-heart-off-broadway-2026'] });
});

test('no args is an empty string', () => {
  assert.deepEqual(runScriptArgs({}), { ok: true, args: '', argv: [] });
});

test('other shapes and spaced elements are refused', () => {
  assert.equal(runScriptArgs({ args: { apply: true } }).ok, false);
  assert.equal(runScriptArgs({ arguments: ['--reason=two words'] }).ok, false);
});

test('an empty args does not hide a non-empty arguments; both set is refused', () => {
  assert.deepEqual(runScriptArgs({ args: '', arguments: ['--apply'] }), { ok: true, args: '--apply', argv: ['--apply'] });
  assert.deepEqual(runScriptArgs({ args: null, arguments: ['--apply'] }), { ok: true, args: '--apply', argv: ['--apply'] });
  assert.equal(runScriptArgs({ args: '--x', arguments: ['--apply'] }).ok, false);
  assert.equal(runScriptArgs({ arguments: [1] }).ok, false);
});

test('BRO-9223: ingest-manual-review.js via run-script takes stars only, no score or text', () => {
  const base = ['--show=x', '--outlet=y', '--url=https://example.com/p/1', '--stars=4/5', '--no-rebuild'];
  const ok = runScriptArgs({ script: 'ingest-manual-review.js', args: base });
  assert.equal(ok.ok, true);
  for (const bad of ['--score=95', '--text-file=/tmp/x.txt', '--text=hello', '--full-text=hello']) {
    const r = runScriptArgs({ script: 'ingest-manual-review.js', args: [...base, bad] });
    assert.equal(r.ok, false, bad);
    assert.match(r.reason, /stars only/);
  }
  // the same flags stay legal for other scripts
  assert.equal(runScriptArgs({ script: 'other.js', args: ['--score=95'] }).ok, true);
  // a string form is checked too
  assert.equal(runScriptArgs({ script: 'ingest-manual-review.js', args: '--show=x --score=95' }).ok, false);
});

test('BRO-9223: stars-only guard cannot be bypassed by shell characters, big scales or a path prefix', () => {
  const base = ['--show=x', '--outlet=y', '--stars=4/5'];
  // `--sc$ore=95` becomes --score=95 once shell characters are stripped; the check must see the stripped form
  for (const bad of ['--sc$ore=95', '--te;xt=hi', '--score', '95', '--force-clear-stale-flag', '--provisional', '--sc""ore=95', '"--score=95"', '--critic=a\\b', '--stars=95/100', '--stars=6/5', '--stars=4']) {
    for (const script of ['ingest-manual-review.js', './scripts/ingest-manual-review.js', 'scripts/ingest-manual-review.js']) {
      assert.equal(runScriptArgs({ script, args: [...base.filter((a) => !(bad.startsWith('--stars') && a.startsWith('--stars'))), bad] }).ok, false, `${script} ${bad}`);
    }
  }
  assert.equal(runScriptArgs({ script: 'ingest-manual-review.js', args: [...base, '--stars=8/10'].filter((a) => a !== '--stars=4/5') }).ok, true);
});

test('a script that writes only with --apply is refused without it: it would exit 0 having changed nothing (BRO-10533)', () => {
  const args = '--from=a-2018/x--y.json --to-show=b-2018 --method=markers';
  for (const a of [{ args }, { arguments: args.split(' ') }, {}]) {
    const r = runScriptArgs({ script: 'copy-multishow-section.js', ...a });
    assert.equal(r.ok, false);
    assert.match(r.reason, /--apply/);
  }
  assert.equal(runScriptArgs({ script: 'copy-multishow-section.js', args: `${args} --apply` }).ok, true);
  assert.equal(runScriptArgs({ script: 'validate-data.js', args: '' }).ok, true, 'a script with no such switch is untouched');
});
