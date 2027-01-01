'use strict';
/**
 * BRO-10327: a show retired while a gather job runs must not come back as an
 * orphan folder. At push time, NEW review files under a retired id are moved to
 * _retired/<id>/ (kept, never deleted). Top-level underscore folders are not
 * read as shows.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const LIST_URL = 'https://api.github.com/repos/thomaspryor/broadway-scorecard-data/contents/retired-show-ids.json';

/** Pure: <id>/<f> -> _retired/<id>/<f>; _pending/<id>/<f> -> _retired/<id>/pending--<f>; else null. */
function retiredCopyPath(rel) {
  const p = String(rel || '').split('/');
  if (p.length === 2 && p[0] && !/^[_.]/.test(p[0]) && p[1].endsWith('.json')) return `_retired/${p[0]}/${p[1]}`;
  if (p.length === 3 && p[0] === '_pending' && p[1] && !p[1].startsWith('.') && p[2].endsWith('.json')) return `_retired/${p[1]}/pending--${p[2]}`;
  return null;
}

const idOf = (rel) => { const p = rel.split('/'); return p[0] === '_pending' ? p[1] : p[0]; };

function fetchList(token) {
  // The token goes to curl on stdin, never in argv.
  const out = execFileSync('curl', ['-sS', '--fail', '--connect-timeout', '10', '--max-time', '30', '-K', '-', LIST_URL], {
    input: `header = "Authorization: Bearer ${token}"\nheader = "Accept: application/vnd.github.raw+json"\n`,
    encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 26,
  });
  const list = JSON.parse(out);
  if (!Array.isArray(list)) throw new Error('not a list');
  return list;
}

/** The retired ids as of now, falling back (with a warning) to the local copy from job start. */
function retiredIdsAtPushTime({ env = process.env, readList = fetchList, warn = (m) => process.stderr.write(`::warning::retired-show guard: ${m}\n`) } = {}) {
  const token = env.REVIEW_TEXTS_TOKEN;
  if (token) {
    try { return new Set(readList(token).map((e) => e && e.id).filter(Boolean)); } catch { warn('could not read the current retired list; using the local copy'); }
  } else warn('no REVIEW_TEXTS_TOKEN; using the local retired list');
  try { return new Set(require('./retired-show-ids').loadRetiredIds().map((e) => e && e.id).filter(Boolean)); } catch { warn('local retired list unreadable; nothing redirected'); return new Set(); }
}

function blobAt(repo, spec) {
  try { return execFileSync('git', ['rev-parse', '--verify', '--quiet', spec], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null; } catch { return null; }
}

/**
 * Move each NEW file in `rels` whose show is retired into _retired/. A copy
 * already kept there (disk, index or HEAD: a sparse checkout hides the disk
 * one) is never overwritten: identical content drops the new file, different
 * content takes a numeric suffix.
 * @returns {{rels: string[], retired: {from: string, to: string, duplicate: boolean}[]}}
 *   rels = what to stage; duplicates are left out of it.
 */
function redirectRetired(repo, rels, { retiredIds, isNew = () => true } = {}) {
  const candidates = rels.filter((r) => retiredCopyPath(r) && isNew(r) && fs.existsSync(path.join(repo, r)));
  if (!candidates.length) return { rels, retired: [] };
  const ids = retiredIds ? new Set(retiredIds) : retiredIdsAtPushTime();
  const moves = new Map();
  for (const from of candidates) {
    if (!ids.has(idOf(from))) continue;
    const mine = execFileSync('git', ['hash-object', '--', from], { cwd: repo, encoding: 'utf8' }).trim();
    const base = retiredCopyPath(from);
    let to = base;
    let duplicate = false;
    for (let n = 2; ; n++) {
      const abs = path.join(repo, to);
      const held = fs.existsSync(abs)
        ? execFileSync('git', ['hash-object', '--', to], { cwd: repo, encoding: 'utf8' }).trim()
        : blobAt(repo, `:${to}`) || blobAt(repo, `HEAD:${to}`);
      if (!held) break;
      if (held === mine) { duplicate = true; break; }
      to = base.replace(/\.json$/, `-${n}.json`);
    }
    if (duplicate) fs.unlinkSync(path.join(repo, from));
    else {
      fs.mkdirSync(path.dirname(path.join(repo, to)), { recursive: true });
      fs.renameSync(path.join(repo, from), path.join(repo, to));
    }
    moves.set(from, { from, to, duplicate });
    process.stderr.write(`::warning::retired-show guard: ${idOf(from)} is retired; ${duplicate ? 'dropped a copy already kept at' : 'moved a new file to'} ${to}\n`);
  }
  return {
    rels: rels.flatMap((r) => { const m = moves.get(r); if (!m) return [r]; return m.duplicate ? [] : [m.to]; }),
    retired: [...moves.values()],
  };
}

module.exports = { retiredCopyPath, retiredIdsAtPushTime, redirectRetired };
