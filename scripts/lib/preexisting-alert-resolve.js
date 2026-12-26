'use strict';
// BRO-9069: land-preexisting:<file>::<test> alerts are opened by land.yml when a
// test is red on origin/main, and nothing ever resolved them. A fixed test left
// the ledger entry open and "quiet", which check-alert-condition-absent.js reads
// as "cannot tell" for good, so every such card stayed unclosable.
const PREFIX = 'land-preexisting:';

/** Test file path inside a land-preexisting key, or null (lint-workflows::x etc). */
function testFileOfKey(key) {
  if (typeof key !== 'string' || !key.startsWith(PREFIX)) return null;
  const file = key.slice(PREFIX.length).split('::')[0].trim();
  // .test.ts too (unit-tests-tsx keys, e.g. tests/unit/box-office-status.test.ts): the
  // runner retries those under tsx via needsTsx.
  return /^[A-Za-z0-9][A-Za-z0-9_./-]*\.test\.(?:mjs|ts)$/.test(file) && !file.includes('..') ? file : null;
}

// BRO-9069 (lint-committed-pii, 2026-12-21): a lint-workflows::<label> key was never
// resolved either, so a fixed audit left its alert open for good. Only labels the
// gauntlet runs as a bare `node scripts/<label>.js` (its `for s in ... do lwgate "$s"`
// list) are re-runnable here; anything else (actionlint, gitleaks, decayed-exemptions,
// flagged audits) stays open, as before.

/** The labels land-gauntlet.sh's lint_workflows() runs as bare `node scripts/<s>.js`. */
function bareLintLabels(gauntletText) {
  const m = /\n\s*for s in \\\n([\s\S]*?); do\n\s*lwgate "\$s" node "scripts\/\$s\.js"\n/.exec(String(gauntletText || ''));
  if (!m) return new Set();
  return new Set(m[1].split(/[\s\\]+/).filter(x => /^[a-z][a-z0-9-]*$/.test(x)));
}

/** The bare lint label inside a land-preexisting:lint-workflows::<label> key, or null. */
function lintLabelOfKey(key, bareLabels) {
  if (typeof key !== 'string' || !key.startsWith(`${PREFIX}lint-workflows::`)) return null;
  const label = key.slice(`${PREFIX}lint-workflows::`.length).trim();
  return /^[a-z][a-z0-9-]*$/.test(label) && bareLabels && bareLabels.has(label) ? label : null;
}

/** Open lint-workflows keys grouped by bare label: { label: [key,...] }. */
function openKeysByLintLabel(conditions, bareLabels) {
  const out = {};
  for (const [key, c] of Object.entries(conditions || {})) {
    if (!c || c.status !== 'open') continue;
    const label = lintLabelOfKey(key, bareLabels);
    if (label) (out[label] = out[label] || []).push(key);
  }
  return out;
}

/** Open land-preexisting keys grouped by test file: { file: [key,...] }. */
function openKeysByFile(conditions) {
  const out = {};
  for (const [key, c] of Object.entries(conditions || {})) {
    if (!c || c.status !== 'open') continue;
    const file = testFileOfKey(key);
    if (file) (out[file] = out[file] || []).push(key);
  }
  return out;
}

/** True when a plain-node test run failed only because it loads TypeScript (needs tsx). */
function needsTsx(output) {
  const o = String(output || '');
  return /ERR_UNKNOWN_FILE_EXTENSION[^\n]*\.tsx?\b/.test(o)
    || /ERR_MODULE_NOT_FOUND[^\n]*Cannot find module '[^']*\/src\/[^']*'/.test(o)
    || /Cannot find module '[^']+\.ts'/.test(o);
}

module.exports = { PREFIX, testFileOfKey, openKeysByFile, needsTsx, bareLintLabels, lintLabelOfKey, openKeysByLintLabel };
