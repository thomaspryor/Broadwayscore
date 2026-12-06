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

// --review-edit=<file>:<field>=  /  --review-edit='<show>/<file name>.json:<field>='
// Only literal identifiers count; placeholders (<field>, ${field}) are skipped.
// A quoted file part may hold spaces, as new-fix-plan.js accepts.
const REVIEW_EDIT_RE = /review-edit=(?:'[^':\n]+|"[^":\n]+|[^\s:'"]+):([A-Za-z_$][\w$]*)=/g;
// "set <field>=true|false" phrased as a fix-plan step (any identifier), and
// "set <field> via/through a ... fix plan" (camelCase identifiers only, so
// ordinary words like "set it via" are not read as fields).
const SET_FIELD_RE = /\b[Ss]et (?:([A-Za-z_$][\w$]*)=(?:true|false)\b|([a-z_$][\w$]*[A-Z_][\w$]*) (?:via|through|with)\b)/g;
const FIX_PLAN_CONTEXT_RE = /fix[ -]plan|review-edit|new-fix-plan/i;
// Fix plans also edit commercial data (--commercial-edit); those fields are not
// review-text fields, so a sentence about one is not checked here.
const NON_REVIEW_EDIT_RE = /commercial-edit/i;
const CONTEXT_CAP = 400;

// Sentence end: . ! ? or ; then optional closing quotes/brackets, then
// whitespace or end of text ("show.recouped" or "file.json" is not an end).
const SENTENCE_END_RE = /[.!?;]['"`)\]]*(?=\s|$)/g;
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#)/;
const lineKind = (line) => (line.trim() === '' ? 'blank' : COMMENT_LINE_RE.test(line) ? 'comment' : 'code');

// The sentence around a match. A hint wrapped across source lines still reads
// as one sentence, so neighbouring lines of the same kind (comment to comment,
// code/string to code/string) are joined; a blank line or a switch between
// comment and code is a hard boundary, and so is a sentence end. Capped at
// CONTEXT_CAP chars each side. A set-phrase counts only when its own sentence
// routes it through a fix plan, so unrelated prose (the commercial-data
// recouped flag, the tour-art ok flag) is skipped.
function sentenceAround(text, index, length) {
  const lineStart = (i) => text.lastIndexOf('\n', i - 1) + 1;
  const lineEnd = (i) => { const e = text.indexOf('\n', i); return e < 0 ? text.length : e; };
  const lineAt = (i) => text.slice(lineStart(i), lineEnd(i));
  const kind = lineKind(lineAt(index));
  let lo = lineStart(index);
  while (lo > 0 && index - lo < CONTEXT_CAP && lineKind(lineAt(lo - 1)) === kind) lo = lineStart(lo - 1);
  let hi = lineEnd(index + length);
  while (hi < text.length && hi - index < CONTEXT_CAP && lineKind(lineAt(hi + 1)) === kind) hi = lineEnd(hi + 1);
  let start = lo;
  for (const m of text.slice(lo, index).matchAll(SENTENCE_END_RE)) start = lo + m.index + m[0].length;
  const from = index + length;
  const endMatch = text.slice(from, hi).match(new RegExp(SENTENCE_END_RE.source));
  return text.slice(start, endMatch ? from + endMatch.index : hi);
}

/**
 * @param {string} source file text
 * @returns {{ field: string, kind: 'review-edit'|'set', line: number }[]}
 */
function extractHintFields(source) {
  const out = [];
  const lineOf = (i) => source.slice(0, i).split('\n').length;
  for (const m of source.matchAll(REVIEW_EDIT_RE)) {
    if (/commercial-edit=/.test(source.slice(Math.max(0, m.index - 2), m.index))) continue;
    out.push({ field: m[1], kind: 'review-edit', line: lineOf(m.index) });
  }
  for (const m of source.matchAll(SET_FIELD_RE)) {
    const sentence = sentenceAround(source, m.index, m[0].length);
    if (FIX_PLAN_CONTEXT_RE.test(sentence) && !NON_REVIEW_EDIT_RE.test(sentence)) {
      out.push({ field: m[1] || m[2], kind: 'set', line: lineOf(m.index) });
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
