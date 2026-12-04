'use strict';
/**
 * alert-hint-fields.js (BRO-8746)
 *
 * Alert hints and CLI messages tell a person which review-text field to set
 * through a fix plan (scripts/new-fix-plan.js --review-edit=<file>:<field>=...).
 * review-field-edit.js only applies fields in REVIEW_TEXT_EDITABLE_FIELDS, so a
 * hint naming any other field documents a route that cannot work (BRO-8265:
 * the held-out queue hint routed heldOutFlagStands through a fix plan while
 * the allowlist rejected it).
 *
 * Pure helpers: pull every literal field name a fix-plan hint names out of
 * source text, and list the ones the allowlist does not carry.
 */

// --review-edit=<file>:<field>=  /  --review-edit='<show>/<file>.json:<field>='
// Only literal identifiers count; placeholders (<field>, ${field}) are skipped.
const REVIEW_EDIT_RE = /review-edit=['"]?[^\s:'"]+:([A-Za-z_$][\w$]*)=/g;
// "set <field>=true|false" phrased as a fix-plan step.
const SET_FIELD_RE = /\bset ([A-Za-z_$][\w$]*)=(?:true|false)\b/g;
const FIX_PLAN_CONTEXT_RE = /fix[ -]plan|review-edit|new-fix-plan/i;

// The sentence around a match: back to the previous ". " / newline and forward
// to the next one (quotes and backticks are not boundaries, so a hint written as
// a backticked set-phrase followed by "through a fix plan" still reads as one sentence). A set-to-true/false phrase counts only
// when its own sentence routes it through a fix plan, so unrelated prose (the
// commercial-data recouped flag, the tour-art ok flag) is not swept in.
function sentenceAround(text, index, length) {
  const before = text.slice(0, index);
  const startCandidates = [before.lastIndexOf('. '), before.lastIndexOf('\n')];
  const start = Math.max(...startCandidates) + 1;
  const rest = text.slice(index + length);
  const ends = [rest.indexOf('. '), rest.indexOf('\n')].filter((i) => i >= 0);
  const end = index + length + (ends.length ? Math.min(...ends) : rest.length);
  return text.slice(start, end);
}

/**
 * @param {string} source file text
 * @returns {{ field: string, kind: 'review-edit'|'set', line: number }[]}
 */
function extractHintFields(source) {
  const out = [];
  const lineOf = (i) => source.slice(0, i).split('\n').length;
  for (const m of source.matchAll(REVIEW_EDIT_RE)) {
    out.push({ field: m[1], kind: 'review-edit', line: lineOf(m.index) });
  }
  for (const m of source.matchAll(SET_FIELD_RE)) {
    if (FIX_PLAN_CONTEXT_RE.test(sentenceAround(source, m.index, m[0].length))) {
      out.push({ field: m[1], kind: 'set', line: lineOf(m.index) });
    }
  }
  return out;
}

/**
 * @param {{ file: string, source: string }[]} files
 * @param {string[]} allowlist REVIEW_TEXT_EDITABLE_FIELDS
 * @returns {{ file: string, field: string, kind: string, line: number }[]} hint fields not in the allowlist
 */
function findUnlistedHintFields(files, allowlist) {
  const allowed = new Set(allowlist);
  const bad = [];
  for (const { file, source } of files) {
    for (const hit of extractHintFields(source)) {
      if (!allowed.has(hit.field)) bad.push({ file, ...hit });
    }
  }
  return bad;
}

module.exports = { extractHintFields, findUnlistedHintFields };
