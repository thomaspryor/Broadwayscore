'use strict';
// BRO-9360: CI checks out main at depth 1, so a test that asks the REAL repo for `HEAD~N` gets a
// failed git call (null/throw) there while passing on every full local clone. Flag any test line
// that names the repo root and a `HEAD~N` ref together. Temp-repo tests (mkdtemp + git init) are fine.
// Opt out on the line with `shallow-ok: <reason>`. Heuristic: line-based, so a call split across
// lines or relying on the default cwd is not seen; it catches the common one-line form.
const ROOT_RE = /\b(?:ROOT|REPO_ROOT|repoRoot|REPO|root)\b|process\.cwd\(\)/;
// HEAD~, HEAD~N, HEAD^, HEAD^N: quoted or inside a shell command string.
const HIST_RE = /(?:^|[\s'"`=.])HEAD(?:~(?!0(?!\d))\d*|\^(?!\{)\d*)(?!\w)/; // not HEAD~0 / HEAD^{tree}; ranges ok

/** -> [{ line, text }] for each line that diffs the real repo's history. */
function findShallowHistoryUses(src) {
  const out = [];
  src.split('\n').forEach((text, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(text)) return; // comment lines
    if (HIST_RE.test(text) && ROOT_RE.test(text) && !/shallow-ok:/.test(text)) out.push({ line: i + 1, text: text.trim() });
  });
  return out;
}

module.exports = { findShallowHistoryUses };
