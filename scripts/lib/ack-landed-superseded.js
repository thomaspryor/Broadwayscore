'use strict';

// BRO-9537: git evidence for ack-landed --superseded-by. A job-stranded tip can
// never reach origin/main when a LATER landed commit rewrote the same lines
// (BRO-9533's one-line marker vs BRO-9534's own marker + 53 lines). Evidence
// must be content-level, not "a later commit touched the file" (that would ack
// genuinely unlanded work): the tip's change is replayed onto origin/main with
// a 3-way merge-tree (base = tip's parent). Superseded only if
//   - the tip is ONE non-merge commit, not an ancestor of origin/main, with no
//     patch twin on origin/main (those take the normal ack path);
//   - the replay CONFLICTS on >=1 file (main rewrote what the tip changed);
//   - nothing in the tip would still apply cleanly: every non-conflicting tip
//     file already matches origin/main, and in each conflicting file resolving
//     the conflicts in main's favour (merge-file --ours) yields main's file
//     unchanged, so no clean hunk of the tip is missing from main;
//   - no merge commit among the unlanded job commits (git cherry skips merges);
//   - `sup` is an origin/main commit in tip^..origin/main touching a
//     conflicting file.
// Every git failure refuses (fail closed); nothing here swallows an error.

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function computeSupersededEvidence(tipSha, supSha, opts = {}) {
  const cwd = opts.cwd || require('./repo-root').MAIN_REPO_ROOT;
  const base = opts.base || 'origin/main';
  const run = (args, extra = {}) => {
    const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...extra });
    return { status: r.status, out: String(r.stdout || '').trim(), err: String(r.stderr || '').trim() };
  };
  const fail = (error) => ({ ok: false, error });
  const rp = (rev) => run(['rev-parse', '--verify', '--end-of-options', `${rev}^{commit}`]);
  const tipR = rp(tipSha);
  if (tipR.status !== 0) return fail(`stranded tip ${tipSha} is not a commit in this repo (pruned or never fetched): ${tipR.err}`);
  const supR = rp(supSha);
  if (supR.status !== 0) return fail(`--superseded-by ${supSha} is not a commit in this repo: ${supR.err}`);
  const tip = tipR.out;
  const sup = supR.out;
  if (run(['merge-base', '--is-ancestor', tip, base]).status === 0) {
    return fail(`stranded tip ${tip.slice(0, 11)} is already on ${base} — use the normal ack (drop --superseded-by)`);
  }
  const parents = run(['rev-list', '--parents', '-n', '1', tip]).out.split(' ').slice(1);
  if (parents.length !== 1) return fail(`stranded tip ${tip.slice(0, 11)} is ${parents.length ? 'a merge commit' : 'a root commit'}; the superseded path only handles a single non-merge tip`);
  const baseCommit = run(['merge-base', tip, base]);
  if (baseCommit.status !== 0) return fail(`no merge-base between ${tip.slice(0, 11)} and ${base}: ${baseCommit.err}`);
  // Every job commit except the tip must already be on main (ancestor or twin).
  const cherry = run(['cherry', base, tip, baseCommit.out]);
  if (cherry.status !== 0) return fail(`git cherry failed: ${cherry.err}`);
  const unlanded = cherry.out.split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1).trim());
  if (unlanded.length !== 1 || unlanded[0] !== tip) {
    return fail(`the superseded path needs EVERY job commit except the tip on ${base}; unlanded job commits: ${unlanded.map((s) => s.slice(0, 11)).join(', ') || '(none — tip is a patch twin on main; use the normal ack)'}`);
  }
  const patchId = (rev) => {
    const show = run(['show', '--no-color', rev]);
    if (show.status !== 0) return '';
    const pid = spawnSync('git', ['patch-id', '--stable'], { cwd, encoding: 'utf8', input: show.out + '\n' });
    return String(pid.stdout || '').split(/\s+/)[0] || '';
  };
  const tipPatchId = patchId(tip);
  const files = run(['diff-tree', '-z', '--no-commit-id', '--name-only', '-r', '--root', tip]).out.split('\0').filter(Boolean);
  if (!files.length) return fail(`stranded tip ${tip.slice(0, 11)} changes no files`);
  if (run(['rev-list', '--merges', tip, '--not', base]).out) return fail(`the job branch has a merge commit not on ${base}; its own resolution edits cannot be proven present`);
  const mt = run(['merge-tree', '--write-tree', '--name-only', '-z', `--merge-base=${parents[0]}`, base, tip]);
  if (mt.status !== 0 && mt.status !== 1) return fail(`git merge-tree failed (exit ${mt.status}): ${mt.err}`);
  if (mt.status === 0) {
    return fail(`replaying the tip onto ${base} merges cleanly: its change is either already present (content-landed — use the normal ack) or still missing (unlanded). Not superseded`);
  }
  // -z output: <tree>\0<conflicted path>\0...\0\0<messages>. run() trims, which is safe: it only strips outer whitespace.
  const parts = mt.out.split('\0');
  const tree = parts[0];
  const conflicted = [];
  for (let i = 1; i < parts.length && parts[i] !== ''; i++) conflicted.push(parts[i]);
  const conflictFiles = files.filter((f) => conflicted.includes(f));
  if (!conflictFiles.length) return fail('the replay conflicts only on files the tip did not change; cannot establish supersession');
  const blobAt = (rev, f) => { const r = run(['rev-parse', `${rev}:${f}`]); return r.status === 0 ? r.out : null; };
  const stillMissing = files.filter((f) => !conflictFiles.includes(f) && blobAt(tree, f) !== blobAt(base, f));
  const hunkLeft = [];
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-sup-'));
  try {
    const dump = (rev, f, name) => {
      const r = spawnSync('git', ['cat-file', 'blob', `${rev}:${f}`], { cwd, maxBuffer: 64 * 1024 * 1024 });
      const out = path.join(tmp, name);
      fs.writeFileSync(out, r.status === 0 ? r.stdout : '');
      return { out, exists: r.status === 0, buf: r.status === 0 ? r.stdout : Buffer.alloc(0) };
    };
    for (const f of conflictFiles) {
      const b = dump(parents[0], f, 'base');
      const m = dump(base, f, 'main');
      const t = dump(tip, f, 'tip');
      if (!t.exists) { hunkLeft.push(`${f} (the tip deletes it; that deletion never landed)`); continue; }
      if (!m.exists) continue; // main deleted what the tip modified: superseded by the deletion
      const mf = spawnSync('git', ['merge-file', '-p', '--ours', m.out, b.out, t.out], { cwd, maxBuffer: 64 * 1024 * 1024 });
      if (mf.status === null || mf.status < 0 || mf.status > 127 || mf.error) return fail(`git merge-file failed for ${f}`);
      if (!Buffer.from(mf.stdout).equals(m.buf)) hunkLeft.push(`${f} (a non-conflicting hunk of the tip is not on ${base})`);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); }
  if (hunkLeft.length) return fail(`part of the tip is unlanded, not superseded: ${hunkLeft.join('; ')}`);
  if (stillMissing.length) return fail(`tip changes in ${stillMissing.join(', ')} would still apply cleanly to ${base} — that part is unlanded, not superseded`);
  if (run(['merge-base', '--is-ancestor', sup, base]).status !== 0) return fail(`--superseded-by ${sup.slice(0, 11)} is not an ancestor of ${base}`);
  const touching = run(['rev-list', `${parents[0]}..${base}`, '--', ...conflictFiles]);
  if (touching.status !== 0) return fail(`git rev-list failed: ${touching.err}`);
  if (!touching.out.split('\n').includes(sup)) return fail(`--superseded-by ${sup.slice(0, 11)} is not a commit in ${parents[0].slice(0, 11)}..${base} touching a conflicting file (${conflictFiles.join(', ')})`);
  return {
    ok: true, tip, sup, tipPatchId, files, conflictFiles,
    supersededAuthorTs: run(['show', '-s', '--format=%aI', sup]).out,
  };
}

module.exports = { computeSupersededEvidence };
