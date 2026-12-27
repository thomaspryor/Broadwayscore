// BRO-9564: workflows whose job rewrites tracked files as byproducts must discard the unstaged
// copies before the push script runs, or its autostash restore records an autostash-conflict row.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (f) => fs.readFileSync(new URL(`../../.github/workflows/${f}`, import.meta.url), 'utf8');
const pushAfterDiscard = (text, discardRe) => {
  const lines = text.split('\n');
  const pushes = lines.map((l, i) => (/bash scripts\/lib\/push-with-retry\.sh/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.ok(pushes.length > 0);
  return { lines, pushes, discards: lines.map((l, i) => (discardRe.test(l) ? i : -1)).filter((i) => i >= 0) };
};

test('check-performance.yml: both bundle-size commit steps discard build byproducts right before the push', () => {
  const { pushes, discards } = pushAfterDiscard(read('check-performance.yml'), /git checkout -- \./);
  const bundlePushes = pushes.slice(0, 2);
  for (const p of bundlePushes) assert.ok(discards.some((d) => d < p && p - d <= 3), `no discard before push at line ${p + 1}`);
});

test('reddit-engagement-digest.yml: draft commit step discards the audit byproducts before the push', () => {
  const text = read('reddit-engagement-digest.yml');
  assert.match(text, /for f in data\/audit\/show-review-gap\.json data\/audit\/url-mismatch-suspects\.json; do git checkout -- "\$f"/);
});

// BRO-9564 class guard: any job that builds the site (npm run build / prebuild.sh) or regenerates the mobile
// artifacts rewrites thousands of tracked public/ files. If a later step in the same job runs
// push-with-retry.sh without those files staged or discarded in between, the autostash restore conflicts
// with upstream's copy (Auto-Maintain Show Data, Test UGC Features, Opening Night Broadcast rows, Dec 2026).
import yaml from 'js-yaml';
import path from 'node:path';

const WF_DIR = new URL('../../.github/workflows/', import.meta.url);
const BUILD_RE = /\bnpm run build\b|scripts\/prebuild\.sh|generate-mobile-artifacts\.sh|generate-mobile-show-details\.js/;
const PUSH_RE = /bash scripts\/lib\/push-with-retry\.sh/;
// Staging the regenerated detail files, or discarding every unstaged public/ edit, both leave nothing for
// the autostash to restore.
const HANDLED_RE = /git add\b[^\n]*\bpublic\/data\/shows|git checkout -- (?:\.|public\/?|public\/data\/?)(?=\s|$|;)/m;

export function unhandledBuildPushes(workflows) {
  const out = [];
  for (const [file, text] of Object.entries(workflows)) {
    let doc;
    try { doc = yaml.load(text); } catch { continue; }
    for (const [jobName, job] of Object.entries(doc?.jobs || {})) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const runOf = (s) => String(s?.run || '');
      const built = steps.findIndex((s) => BUILD_RE.test(runOf(s)));
      if (built < 0) continue;
      steps.forEach((s, i) => {
        if (i < built || !PUSH_RE.test(runOf(s))) return;
        if (!steps.slice(built, i + 1).some((x) => HANDLED_RE.test(runOf(x)))) out.push(`${file} ${jobName}: "${s.name}"`);
      });
    }
  }
  return out;
}

test('class guard: no job pushes after a site/mobile build without staging or discarding public/', () => {
  const dir = WF_DIR.pathname;
  const workflows = Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  assert.deepEqual(unhandledBuildPushes(workflows), []);
});

test('unhandledBuildPushes: flags a build-then-push job, passes once public/ is discarded or staged', () => {
  const wf = (between) => `jobs:\n  j:\n    steps:\n      - run: npm run build\n${between}      - name: push\n        run: bash scripts/lib/push-with-retry.sh\n`;
  assert.deepEqual(unhandledBuildPushes({ 'a.yml': wf('') }), ['a.yml j: "push"']);
  assert.deepEqual(unhandledBuildPushes({ 'a.yml': wf('      - run: git checkout -- public/\n') }), []);
  assert.deepEqual(unhandledBuildPushes({ 'a.yml': wf('      - run: git add public/data/shows/\n') }), []);
  assert.deepEqual(unhandledBuildPushes({ 'a.yml': wf('      - run: git checkout -- public/data/foo.json\n') }), ['a.yml j: "push"']);
});


// BRO-9564 class guard, byproduct writers: validate-data.js and build-slug-redirects.js rewrite tracked files in
// full, and ~20 jobs run one of them (or pre-deploy-check.js, which calls the latter) and then push something else.
// Every such output must be autostash=regenerated so a concurrent upstream copy is kept without a conflict row.
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(WF_DIR.pathname, '../..');
const readRepo = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

// Repo paths the two scripts write, read from their source so a new output is covered the day it is added.
export function wholesaleOutputs(validateSrc, slugSrc) {
  const audits = [...validateSrc.matchAll(/(\w+)\s*=\s*path\.join\(DATA_DIR, 'audit', '([\w.-]+\.json)'\)/g)]
    .filter(([, name]) => new RegExp(`writeAuditArtifact\\(${name}\\b`).test(validateSrc))
    .map(([, , file]) => `data/audit/${file}`);
  const maps = [...slugSrc.matchAll(/path\.join\(outDir, '([\w.-]+\.json)'\)/g)].map(([, file]) => `data/${file}`);
  return [...new Set([...audits, ...maps])];
}

test('class guard: every wholesale output of validate-data.js and build-slug-redirects.js is autostash=regenerated', () => {
  const outputs = wholesaleOutputs(readRepo('scripts/validate-data.js'), readRepo('scripts/build-slug-redirects.js'));
  for (const f of ['data/audit/london-only-nyc-accumulation.json', 'data/audit/tony-coverage-gaps.json', 'data/audit/validation-baseline.json', 'data/slug-redirects.json', 'data/slug-redirects-compact.json']) {
    assert.ok(outputs.includes(f), `extraction no longer finds ${f}`);
  }
  const attrs = execFileSync('git', ['check-attr', 'autostash', '--', ...outputs], { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
  assert.deepEqual(attrs.filter((l) => !l.endsWith(': autostash: regenerated')), []);
});

// pre-deploy-check.js may also edit vercel.json, which people edit by hand, so it can never be autostash=regenerated:
// a job that runs the check and later pushes has to discard it in between.
export function undiscardedPreDeployPushes(workflows) {
  const out = [];
  for (const [file, text] of Object.entries(workflows)) {
    let doc;
    try { doc = yaml.load(text); } catch { continue; }
    for (const [jobName, job] of Object.entries(doc?.jobs || {})) {
      const code = (Array.isArray(job?.steps) ? job.steps : [])
        .map((s) => (/commit-scraper-spend-ledger/.test(s?.uses || '') ? 'bash scripts/lib/push-with-retry.sh' : String(s?.run || '')))
        .join('\n').split('\n').filter((l) => !/^\s*#/.test(l));
      // every check run, not just the first: a later check followed by a push dirties the tree again
      let dirty = false;
      for (const l of code) {
        if (/node scripts\/pre-deploy-check\.js/.test(l)) dirty = true;
        else if (/git checkout -- (?:\.(?=\s|$)|.*\bvercel\.json)/.test(l)) dirty = false;
        else if (dirty && PUSH_RE.test(l)) { out.push(`${file} ${jobName}`); break; }
      }
    }
  }
  return out;
}

test('class guard: no job pushes after pre-deploy-check.js without discarding vercel.json', () => {
  const dir = WF_DIR.pathname;
  const workflows = Object.fromEntries(fs.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
  assert.ok(/node scripts\/pre-deploy-check\.js/.test(workflows['update-deploy-watermark.yml']));
  assert.deepEqual(undiscardedPreDeployPushes(workflows), []);
  const wf = (between) => `jobs:\n  j:\n    steps:\n      - run: |\n          node scripts/pre-deploy-check.js\n${between}          bash scripts/lib/push-with-retry.sh\n`;
  assert.deepEqual(undiscardedPreDeployPushes({ 'a.yml': wf('') }), ['a.yml j']);
  assert.deepEqual(undiscardedPreDeployPushes({ 'a.yml': wf('          git checkout -- vercel.json\n') }), []);
  const twice = wf('          git checkout -- vercel.json\n') + '          node scripts/pre-deploy-check.js\n          bash scripts/lib/push-with-retry.sh\n';
  assert.deepEqual(undiscardedPreDeployPushes({ 'a.yml': twice }), ['a.yml j']);
});

test('test.yml: data-validation discards the validate-data.js side outputs before its digest-ledger push', () => {
  const steps = yaml.load(read('test.yml')).jobs['data-validation'].steps;
  const run = steps.find((s) => s.name === 'Commit data-audit digest line').run;
  const discard = run.search(/git checkout -- [^\n]*london-only-nyc-accumulation\.json/);
  assert.ok(discard >= 0 && discard < run.indexOf('bash scripts/lib/push-with-retry.sh'));
});
