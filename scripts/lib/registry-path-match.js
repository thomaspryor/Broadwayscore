'use strict';

// One matcher for "does this repo path belong to this registry entry"
// (BRO-2782). Before this, five call sites each hand-rolled
// `path.endsWith(entry.file.replace(/^data\//, ''))`, so a registry entry
// that covers a directory of per-item files could not be added without
// patching all of them in step.
//
// An entry `file` without `*` is a plain file, matched by suffix exactly as
// before. One `*` in the file name (e.g. 'audit/triage/*.json',
// 'audit/orphan-unscored-*.json') covers files DIRECTLY inside that directory
// with that prefix and suffix: no nested paths, and the directory must be a
// whole path segment.

const cache = new Map();

function toRegExp(rel) {
  let re = cache.get(rel);
  if (!re) {
    const star = rel.indexOf('*');
    const slash = rel.lastIndexOf('/');
    if (slash === -1 || star < slash || star !== rel.lastIndexOf('*') || star === rel.length - 1) {
      throw new Error(`registry-path-match: unsupported glob '${rel}' (one '*' in the file name, followed by a suffix)`);
    }
    const lit = (part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(`(^|/)${lit(rel.slice(0, star))}[^/]+${lit(rel.slice(star + 1))}$`);
    cache.set(rel, re);
  }
  return re;
}

/** @param {string} entryFile registry `file` (with or without a leading `data/`)
 *  @param {string} filePath repo-relative path */
function registryPathMatches(entryFile, filePath) {
  const rel = String(entryFile).replace(/^data\//, '');
  const f = String(filePath);
  return rel.includes('*') ? toRegExp(rel).test(f) : f.endsWith(rel);
}

module.exports = { registryPathMatches };
