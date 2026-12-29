/**
 * BRO-10199: a script that reads a show filter and can spend money must refuse
 * `--show ID` (space form). Read as `--show=ID` only, the space form filters
 * nothing and the script runs, and bills, over every show.
 *
 * New script failing here? Add as its first statement (relative path as needed):
 *   require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);
 * or, if it truly reads the space form, list it in HANDLES_BARE_FLAG
 * (scripts/lib/paid-show-flag-handled.json) with the reason.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const { bareShowFlagError } = require('../../scripts/lib/refuse-bare-show-flag.js');
const scan = require('../../scripts/lib/paid-show-flag-scan.js');

const sources = scan.loadSources(ROOT);
const inScope = scan.paidShowFilterScripts(sources);

test('every paid script that reads a show filter refuses the space form', () => {
  assert.ok(inScope.length > 250, `scan found only ${inScope.length} scripts; the scan itself is broken`);
  assert.deepEqual(scan.unguardedPaidScripts(sources), []);
});

test('the handled list has no stale entries', () => {
  for (const [file, reason] of Object.entries(scan.HANDLES_BARE_FLAG)) {
    assert.ok(reason, file);
    assert.ok(inScope.includes(file), `${file} is no longer a paid script with a show filter; drop it from HANDLES_BARE_FLAG`);
    assert.ok(!scan.hasGuard(sources.get(file)), `${file} is both guarded and listed as handling the bare flag`);
  }
});

test('red fixtures: each parser style is caught, directly or through a require', () => {
  const lib = ['scripts/lib/paid.js', "fetch('https://app.scrapingbee.com/api/v1')"];
  const styles = {
    literal: "process.argv.find((a) => a.startsWith('--show='))",
    regex: 'process.argv.map((a) => a.match(/^--shows=(.*)$/))',
    helper: "const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`)); arg('show')",
    argvHelper: "const getArg = (argv, n) => 0; getArg(process.argv, 'shows')",
    split: "const flags = {}; for (const a of process.argv) { const [k, v] = a.slice(2).split('='); flags[k] = v || true; } flags['show']",
    usageOnly: '// node scripts/x.js --show=ID\nparse(process.argv)',
  };
  for (const [name, body] of Object.entries(styles)) {
    const src = `require('./lib/paid');\n${body}\n`;
    assert.deepEqual(scan.unguardedPaidScripts(new Map([lib, ['scripts/x.js', src]])), ['scripts/x.js'], name);
    const guarded = `require('./lib/refuse-bare-show-flag').refuseBareShowFlag(module);\n${src}`;
    assert.deepEqual(scan.unguardedPaidScripts(new Map([lib, ['scripts/x.js', guarded]])), [], `${name} guarded`);
    const [guard] = guarded.split('\n');
    for (const [why, bad] of Object.entries({
      'commented out': `// ${guarded}`, 'in a block comment': `/*\n${guard}\n*/\n${src}`, 'after the work': `${src}main();\n${guard}\n`,
    })) assert.deepEqual(scan.unguardedPaidScripts(new Map([lib, ['scripts/x.js', bad]])), ['scripts/x.js'], `${name}: guard ${why}`);
  }
  const free = new Map([['scripts/x.js', styles.literal]]);
  assert.deepEqual(scan.unguardedPaidScripts(free), [], 'no paid provider: out of scope');
});

test('bareShowFlagError: refuses the space form only', () => {
  assert.match(bareShowFlagError(['--dry-run', '--show', 'hamilton-2015']), /--show=hamilton-2015/);
  assert.match(bareShowFlagError(['--shows']), /--shows=VALUE/);
  assert.match(bareShowFlagError(['--show', '--dry-run']), /--show=VALUE/);
  assert.match(bareShowFlagError(['--show=', 'hamilton-2015']), /--show=hamilton-2015/);
  assert.match(bareShowFlagError(['--show', 'x', '--help']), /--show=x/, '--help must not bypass it');
  for (const ok of [[], ['--show=x'], ['--show='], ['--show=', '--dry-run'], ['--shows=', ''], ['--shows=a,b'], ['--show-id', 'x'], ['--dry-run']]) assert.equal(bareShowFlagError(ok), null, ok.join(' '));
});

test('no npm script ends in a bare --show for a guarded script', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const bad = Object.entries(scripts).filter(([, cmd]) => /--shows?(?=\s|$)/.test(cmd)
    && inScope.some((f) => !scan.HANDLES_BARE_FLAG[f] && cmd.includes(f)));
  assert.deepEqual(bad, []);
});

test('npm run llm:score:show joins the ID and keeps the other flags', () => {
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  // npm appends the arguments to the command; echo stands in for the paid scorer.
  const cmd = scripts['llm:score:show'].replace('npx ts-node', 'echo');
  const run = (extra) => spawnSync('sh', ['-c', `${cmd} ${extra}`], { encoding: 'utf8' });
  assert.match(run('hamilton-2015 --dry-run --limit=1').stdout, /index\.ts --show=hamilton-2015 --dry-run --limit=1\n$/);
  assert.notEqual(run('').status, 0);
});

// Real processes: CommonJS, nested directory and ES module. Run from an empty directory
// with no API keys, and only once the static check has seen the guard, so a removed
// guard cannot start a paid run (dotenv reads .env from the working directory).
for (const file of ['scripts/scrape-london-box-office-roundups.js', 'scripts/video-reviews/score-video-reviews.js', 'scripts/generate-critic-consensus.js']) {
  test(`${file} --show ID exits 2 before doing anything`, (t) => {
    assert.ok(scan.hasGuard(sources.get(file)), `${file} has no guard`);
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'show-flag-guard-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const r = spawnSync(process.execPath, [path.join(ROOT, file), '--show', 'hamilton-2015'], { cwd, encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, HOME: process.env.HOME } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--show=hamilton-2015/);
    assert.equal(r.stdout, '');
  });
}
