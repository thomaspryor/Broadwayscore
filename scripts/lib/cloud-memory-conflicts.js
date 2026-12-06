'use strict';

// BRO-2557: session-stop can discard stderr. Publish an inventory alongside
// the mirror so its existing commit/push also carries it to the CI digest.
// No memo bodies or absolute local paths belong in this public report.
const fs = require('fs');
const path = require('path');

// Saved copies stay below the local source, outside the root-level *.md
// mirror, so they cannot be adopted back as ordinary memories.
const CONFLICT_DIR = '_conflicts';
const REPORT_BASENAME = 'sync-conflicts.json';
let reportSeq = 0;

function publishConflictReport({ src, dest, now = new Date(), settleError = null }) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(src, CONFLICT_DIR), { withFileTypes: true });
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    entries = [];
  }
  const paths = entries
    .filter(e => e.isFile() && /\.cloud-conflict-.+\.md$/.test(e.name))
    .map(e => `${CONFLICT_DIR}/${e.name}`).sort();
  const reportPath = path.join(dest, REPORT_BASENAME);
  let previous;
  try { previous = JSON.parse(fs.readFileSync(reportPath, 'utf8')); }
  catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
  }
  // Keep unresolved copies visible across quiet syncs. Do not dirty the
  // mirror on every session-stop, or introduce a report on a clean machine.
  // BRO-8840: a failed settle step is published too, so the digest can file
  // work for it instead of the failure living only in a session-stop log.
  const err = settleError ? String(settleError).replace(/(?:[A-Za-z]:)?[\\/][^\s'"]*[\\/][^\s'"]*/g, '<path>').slice(0, 200) : null;
  if ((!previous && paths.length === 0 && !err && !fs.existsSync(reportPath))
      || (previous?.version === 1 && previous.conflictCount === paths.length
        && JSON.stringify(previous.paths) === JSON.stringify(paths)
        && (previous.settleError || null) === err)) return;
  const report = { version: 1, generatedAt: now.toISOString(), conflictCount: paths.length, paths };
  if (err) report.settleError = err;
  const tmp = `${reportPath}.tmp-${process.pid}-${reportSeq++}`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(report)}\n`);
    fs.renameSync(tmp, reportPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

// BRO-7228: MEMORY.md is a hand-trimmed index (180 lines / 20KB, hook-enforced,
// "at cap: add => merge one"), so a saved mirror copy of it never needs a
// human, and must never be written back into it: appending a pointer could
// breach the byte cap or resurrect an entry the owner removed on purpose.
// Cloud sessions still reach unindexed memos through INDEX.txt. Five copies sat
// in _conflicts/ for six weeks and the morning digest flagged them daily, so
// each sync moves them to _conflicts/_resolved/. That is a subdirectory, which
// the report above never counts. Unique content always survives (BRO-8840).
// Copies of any other memo still wait for review.
const RESOLVED_DIR = '_resolved';
const COPY_RE = /^MEMORY\.cloud-conflict-.+\.md$/;
const ANY_COPY_RE = /^(.+)\.cloud-conflict-.+\.md$/;

// BRO-8840: a copy needs no human when it is a MEMORY.md copy (above), or when
// its text already matches the live memo it was saved from (both sides agree,
// so there is nothing to choose between).
function needsNoReview(dir, src, name) {
  if (COPY_RE.test(name)) return true;
  const m = ANY_COPY_RE.exec(name);
  if (!m) return false;
  try {
    return fs.readFileSync(path.join(dir, name)).equals(fs.readFileSync(path.join(src, `${m[1]}.md`)));
  } catch (err) {
    // Unreadable or missing: a human-or-agent case, never a reason to stop
    // the other copies from settling.
    if (UNREADABLE.has(err.code)) return false;
    throw err;
  }
}
const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'EMLINK', 'ENOSYS']);
const UNREADABLE = new Set(['ENOENT', 'EISDIR', 'ENOTDIR', 'EACCES', 'EPERM']);

// Move without ever replacing a file: link() fails with EEXIST where
// rename() would silently overwrite, so a racing writer can't be clobbered.
function moveNoClobber(from, resolved, name) {
  for (let n = 0; n < 1000; n++) {
    const target = path.join(resolved, n === 0 ? name : name.replace(/\.md$/, `.dup-${n}.md`));
    try {
      fs.linkSync(from, target);
    } catch (err) {
      if (err.code === 'EEXIST') continue;
      // No hard links on this volume (exFAT, network share): an exclusive
      // copy still never overwrites.
      if (!LINK_UNSUPPORTED.has(err.code)) throw err;
      try { fs.copyFileSync(from, target, fs.constants.COPYFILE_EXCL); }
      catch (e) { if (e.code === 'EEXIST') continue; throw e; }
    }
    fs.unlinkSync(from);
    return;
  }
  throw new Error(`no free _resolved name for ${name}`);
}

function archiveIndexConflictCopies({ src }) {
  const result = { archived: [] };
  const dir = path.join(src, CONFLICT_DIR);
  const resolved = path.join(dir, RESOLVED_DIR);
  let names;
  try {
    names = fs.readdirSync(dir, { withFileTypes: true })
      .filter(e => e.isFile() && needsNoReview(dir, src, e.name)).map(e => e.name).sort();
    if (names.length) fs.mkdirSync(resolved, { recursive: true });
  } catch (err) {
    if (err.code === 'ENOENT') return result;
    throw err;
  }
  const errors = [];
  for (const name of names) {
    try {
      const from = path.join(dir, name);
      // Re-check right before acting: the live memo (or the copy) may have
      // changed since the directory scan, and then it needs review again.
      if (!needsNoReview(dir, src, name)) continue;
      const twin = path.join(resolved, name);
      // BRO-8840: the same copy can re-appear after it was archived (a
      // restore or a second machine brings it back). The old "skip if the
      // twin exists" left it in _conflicts/ forever, so the digest nagged
      // daily. An identical twin means the content is already safe: drop the
      // re-appeared duplicate. A different one is kept as name.dup-N.md.
      let sameAsTwin = false;
      try { sameAsTwin = fs.readFileSync(twin).equals(fs.readFileSync(from)); }
      catch (err) { if (!UNREADABLE.has(err.code)) throw err; }
      if (sameAsTwin) fs.rmSync(from);
      else moveNoClobber(from, resolved, name);
      result.archived.push(name);
    } catch (err) {
      // A parallel session-stop already moved it: that is the goal state.
      // Anything else is recorded, and the remaining copies still settle.
      if (err.code !== 'ENOENT') errors.push(`${name}: ${err.code || err.message}`);
    }
  }
  if (errors.length) result.error = errors.join('; ');
  return result;
}

// An unresolved conflict does not expire: it needs review even if the Mac
// has stopped syncing. Missing reports are normal before the first conflict.
function readConflictDigest(dest) {
  let report;
  try {
    report = JSON.parse(fs.readFileSync(path.join(dest, REPORT_BASENAME), 'utf8'));
    if (report?.version !== 1 || !Array.isArray(report.paths)
        || report.conflictCount !== report.paths.length
        || !report.paths.every(p => typeof p === 'string'
          && p.startsWith(`${CONFLICT_DIR}/`)
          && path.posix.dirname(p) === CONFLICT_DIR && p.endsWith('.md'))) {
      throw new Error('Invalid conflict report');
    }
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    return {
      bannerText: 'Could not read the saved memory conflict report',
      items: [{ title: 'Memory conflict visibility needs checking', detail: `Check cloud-memory/${REPORT_BASENAME}.` }],
    };
  }
  // BRO-8840: MEMORY.md copies settle on their own at the next sync, so they
  // are never shown, even when an older checkout wrote this report.
  const open = report.paths.filter(p => !COPY_RE.test(path.posix.basename(p)));
  const settleError = typeof report.settleError === 'string' ? report.settleError : null;
  if (open.length === 0 && !settleError) return null;
  if (open.length === 0) {
    return {
      generatedAt: report.generatedAt, openPaths: [], settleError,
      bannerText: 'Saved memory copies could not settle on the Mac',
      items: [{ title: 'Settle step failed', detail: settleError }], moreCount: 0,
    };
  }
  return {
    openPaths: open, settleError,
    generatedAt: report.generatedAt,
    bannerText: `${open.length} saved memory ${open.length === 1 ? 'copy' : 'copies'} for a Mac session to merge (nothing for the owner)`,
    items: open.slice(0, 3).map(p => ({
      title: p,
      detail: 'Agent task: on the Mac, merge this copy into its memo, then move it to _conflicts/_resolved/.',
    })),
    moreCount: Math.max(0, open.length - 3),
  };
}

module.exports = {
  CONFLICT_DIR, REPORT_BASENAME, RESOLVED_DIR,
  publishConflictReport, readConflictDigest, archiveIndexConflictCopies,
};
