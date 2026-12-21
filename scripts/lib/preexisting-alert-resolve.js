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
  return /^[A-Za-z0-9][A-Za-z0-9_./-]*\.test\.mjs$/.test(file) && !file.includes('..') ? file : null;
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

module.exports = { PREFIX, testFileOfKey, openKeysByFile, needsTsx };
