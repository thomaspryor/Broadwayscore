'use strict';
// BRO-9360: CI checks out main at depth 1, so a test that asks the REAL repo for `HEAD~N` gets a
// failed git call (null/throw) there while passing on every full local clone. Flag any test line
// that names the repo root and a `HEAD~N` ref together. Temp-repo tests (mkdtemp + git init) are fine.
// Opt out on the line with `shallow-ok: <reason>`.
const ROOT_RE = /\b(?:ROOT|REPO_ROOT|repoRoot|REPO)\b|process\.cwd\(\)/;
const HIST_RE = /['"`]HEAD~\d+/;

/** -> [{ line, text }] for each line that diffs the real repo's history. */
function findShallowHistoryUses(src) {
  const out = [];
  src.split('\n').forEach((text, i) => {
    if (HIST_RE.test(text) && ROOT_RE.test(text) && !/shallow-ok:/.test(text)) out.push({ line: i + 1, text: text.trim() });
  });
  return out;
}

module.exports = { findShallowHistoryUses };
