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

test('rebuild-reviews.yml: the prune ledger the fallback helper unstages is discarded before the push', () => {
  const text = read('rebuild-reviews.yml');
  const helper = text.indexOf('node scripts/lib/unstage-api-fallback-disqualifiers.js');
  const discard = text.indexOf('git checkout -- data/audit/mobile-detail-prune-candidates.json');
  const push = text.indexOf('bash scripts/lib/push-with-retry.sh 25 main');
  assert.ok(helper > 0 && discard > helper && push > discard, 'prune-ledger discard must sit between the helper and the push');
});
