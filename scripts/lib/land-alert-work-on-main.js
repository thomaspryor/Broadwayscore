'use strict';

// BRO-9774: a different ref can land the work while this ref's card stays open.
// No GitHub API/token: fetch by name, then prove ancestry or content on main.
const { spawnSync } = require('child_process');
const { workOnMainEligible } = require('./abandoned-land-alert-resolve.js');

function checkLandAlertWorkOnMain(alert, { remoteRefs, now, cwd, runGit } = {}) {
  const no = reason => ({ onMain: false, ref: alert.ref, reason });
  const yes = reason => ({ onMain: true, ref: alert.ref, reason });
  if (!workOnMainEligible(alert, { remoteRefs, now })) return no('not a live ref with a failure at least 24h old');
  const git = runGit || (args => spawnSync('git', args, {
    cwd, encoding: 'utf8', timeout: 20000, maxBuffer: 16 * 1024 * 1024,
  }));
  const run = args => {
    const r = git(args);
    return { status: r.error ? null : r.status, out: String(r.stdout || '') };
  };
  const tipRef = `refs/remotes/origin/${alert.ref}`;
  // Shallow cron checkouts have main only. Never trust an old remote-tracking
  // ref if this named fetch fails (including a branch deleted since ls-remote).
  const fetched = run(['fetch', '--no-tags', '--no-recurse-submodules', '--no-write-fetch-head', '--refmap=', 'origin',
    '+refs/heads/main:refs/remotes/origin/main', `+refs/heads/${alert.ref}:${tipRef}`]);
  if (fetched.status !== 0) return no('named branch fetch failed');
  const main = run(['rev-parse', '--verify', 'refs/remotes/origin/main^{commit}']);
  const tip = run(['rev-parse', '--verify', `${tipRef}^{commit}`]);
  if (main.status !== 0 || tip.status !== 0) return no('fetched commits unavailable');
  const mainSha = main.out.trim(), tipSha = tip.out.trim();
  const ahead = run(['rev-list', '--count', `${mainSha}..${tipSha}`]);
  if (ahead.status !== 0 || !/^\d+$/.test(ahead.out.trim())) return no('ahead count unavailable');
  if (ahead.out.trim() === '0') return yes('ref is 0 commits ahead of origin/main');
  const base = run(['merge-base', mainSha, tipSha]);
  if (base.status !== 0) return no('merge base unavailable in this checkout');
  const mainTree = run(['rev-parse', `${mainSha}^{tree}`]);
  if (mainTree.status !== 0) return no('main tree unavailable');
  const merged = run(['merge-tree', '--write-tree', mainSha, tipSha]);
  if (merged.status === 0) {
    return merged.out.trim() === mainTree.out.trim()
      ? yes('three-way merge leaves main tree unchanged')
      : no('three-way merge still adds work to main');
  }
  if (merged.status !== 1) return no('three-way merge failed');
  // Conflicting add/add files can contain the landed change plus later work.
  // Fallback is deliberately strict: complete lines, in hunk order, with
  // every removed line absent. A bag of added lines or substring search is
  // not evidence. Missing objects, binary changes and mode changes fail closed.
  return orderedHunksOnMain(run, base.out.trim(), tipSha, mainSha)
    ? yes('ordered whole-line hunks present and removed lines absent')
    : no('conflicting ref still has changes absent from main');
}

function orderedHunksOnMain(run, base, tip, main) {
  const diff = run(['diff', '--raw', '--no-abbrev', '-z', '--no-renames', base, tip]);
  if (diff.status !== 0 || !diff.out) return false;
  const entries = diff.out.split('\0');
  for (let i = 0; i < entries.length - 1; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([a-f0-9]+) ([a-f0-9]+) ([AMD])$/.exec(entries[i]);
    const file = entries[i + 1];
    if (!m || !file) return false;
    const [, , mode, , blob, status] = m;
    const atMain = run(['ls-tree', '-z', main, '--', `:(literal)${file}`]);
    if (atMain.status !== 0) return false;
    if (status === 'D') {
      if (atMain.out) return false;
      continue;
    }
    const entry = /^(\d{6}) \w+ ([a-f0-9]+)\t/.exec(atMain.out);
    if (!entry || entry[1] !== mode) return false;
    if (entry[2] === blob) continue;
    if (!/^100(644|755)$/.test(mode)) return false;
    const content = run(['cat-file', 'blob', entry[2]]);
    const patch = run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--unified=0', base, tip, '--', `:(literal)${file}`]);
    if (content.status !== 0 || patch.status !== 0 || /[\0\uFFFD]/.test(content.out + patch.out)) return false;
    const lines = content.out.split('\n');
    if (lines.at(-1) === '') lines.pop();
    const present = new Set(lines);
    let inHunk = false, changes = 0, next = 0;
    for (const line of patch.out.split('\n')) {
      if (line.startsWith('@@ ')) { inHunk = true; continue; }
      if (!inHunk) continue;
      if (line.startsWith('-')) {
        if (present.has(line.slice(1))) return false;
        changes++;
      } else if (line.startsWith('+')) {
        const found = lines.indexOf(line.slice(1), next);
        if (found === -1) return false;
        next = found + 1;
        changes++;
      }
    }
    if (!changes) return false;
  }
  return true;
}

module.exports = { checkLandAlertWorkOnMain };
