#!/usr/bin/env node
// scripts/lib/skeptic-gap-answers.js (BRO-7872): every gap the skeptic reviewer lists needs an answer.
//
// The skeptic reviewer (BRO-7839, scripts/lib/skeptic-review-stop.mjs --ship-check) asks the owner's question, "Is this
// fully tested?", and lists material gaps with the check that would prove each one. Real sessions ignored the list: one
// recorded a ship-check pass 23 seconds after 5 gaps were listed, then landed. This module decides, from the transcript
// alone, whether each listed gap got an answer. review-coverage.mjs uses it to refuse `--record` (and the land gate and
// Stop coverage check); session-retro.js uses skepticStats() so the digest can read "0" as passed / never ran / failed.
//
// An answer is one line in the session's own text (chat or closing message), after the skeptic run:
//   GAP <n>: ran <command>                 the command must have run after the first skeptic run of this ship-check,
//                                          succeeded, start a command segment, and name a file the gap's check names
//   GAP <n>: cannot run here: <reason>     a concrete reason (real email, real money, the owner's device); "after the
//                                          next cron run" is not one
//   GAP <n>: not a gap: <reason>           the reviewer is wrong; the next skeptic run judges that
// It forces an answer, not a perfect verdict: whether a run really covered the gap is the reviewer's call on its re-read.
//
// PURE (no fs, no clock, no env reads). Events are walkTranscript() events (scripts/lib/transcript-scan.mjs).
'use strict';

// Reason rule shared with the NO-SKEPTIC bypass in skeptic-review-stop.mjs (one source).
const SCHEDULE_ONLY_REASON_RE = /\b(?:cron|schedul\w*|tomorrow|tonight|overnight|next run|nightly|later)\b/i;
const REAL_COST_REASON_RE = /\b(?:e-?mail|broadcast|subscribers?|send(?:s|ing)?|\$\d|money|paid|spend\w*|cost\w*|credits?|device|phone|owner)\b/i;
const PLACEHOLDER_RE = /<[^>\n]{2,}>|\b(?:todo|tbd)\b/i;
const MIN_REASON = 15;
const MIN_RAN_CMD = 12;

/** PURE. Is this a concrete reason (not empty, not an echoed template, not schedule-only)? */
function concreteReason(reason) {
  const r = String(reason || '').trim();
  if (r.length < MIN_REASON || PLACEHOLDER_RE.test(r)) return false;
  return !SCHEDULE_ONLY_REASON_RE.test(r) || REAL_COST_REASON_RE.test(r);
}

const HEADER_GAPS_RE = /^SKEPTIC REVIEW: (\d+) material gap\(s\)/m;
const HEADER_CLEAN_RE = /^SKEPTIC REVIEW: no material gaps/m;
const UNAVAILABLE_RE = /^SKEPTIC REVIEW UNAVAILABLE\b/m;

/**
 * PURE. Read a `--ship-check` report. The gap count comes from the header, because the output is often piped through
 * `| tail` and the list can be cut. -> { verdict: 'gaps'|'clean'|'unavailable'|'none', count, gaps: [{ n, what, check }] }
 */
function parseSkepticReport(text) {
  const s = String(text || '');
  if (UNAVAILABLE_RE.test(s)) return { verdict: 'unavailable', count: 0, gaps: [] };
  if (HEADER_CLEAN_RE.test(s)) return { verdict: 'clean', count: 0, gaps: [] };
  const h = HEADER_GAPS_RE.exec(s);
  if (!h) return { verdict: 'none', count: 0, gaps: [] };
  const count = Number(h[1]);
  const body = s.slice(h.index).split(/^Minor \(optional\):/m)[0];
  const listed = new Map();
  let cur = null;
  for (const line of body.split('\n')) {
    const item = /^(\d+)\. (.+)$/.exec(line);
    if (item) { cur = { n: Number(item[1]), what: item[2].trim(), check: '' }; listed.set(cur.n, cur); continue; }
    const chk = /^\s+check: (.*)$/.exec(line);
    if (chk && cur) cur.check = chk[1].trim();
  }
  const gaps = [];
  for (let n = 1; n <= count; n++) gaps.push(listed.get(n) || { n, what: '(cut from the output you read; see the full report)', check: '' });
  return { verdict: 'gaps', count, gaps };
}

// Tolerates markdown (`**GAP 1:** ran x`), a list number (`1. GAP 1: ...`) and an em dash separator (ship-check review).
const ANSWER_RE = /^[ \t>*_`-]*(?:\d+[.)][ \t]+)?[*_`]*GAP[ \t]*#?(\d+)[ \t]*[*_]*[ \t]*[:.)\u2014\u2013-][ \t]*[*_]*[ \t]*(.+)$/gim;
const RAN_RE = /^ran\b[ \t]*[:\u2014-]?[ \t]*(.+)$/i;
const CANNOT_RE = /^(?:cannot|can't|can not) run(?: here)?[ \t]*[:—-][ \t]*(.+)$/i;
const NOT_GAP_RE = /^not a gap[ \t]*[:—-][ \t]*(.+)$/i;

const RECORD_CMD_RE = /review-coverage\.mjs\b[^\n]*--record\b/;
const ANSWER_ARG_RE = /--answer[= ](?:"((?:[^"\\]|\\.)*)"|'([^']*)')/g;
/** PURE. The `--answer=` values of a `review-coverage.mjs --record` command (others: none). */
function answerArgs(cmd) {
  const c = String(cmd || '');
  if (!RECORD_CMD_RE.test(c)) return [];
  return [...c.matchAll(ANSWER_ARG_RE)].map((m) => (m[1] != null ? m[1].replace(/\\(.)/g, '$1') : m[2]));
}

/** PURE. Every `GAP n: ...` line in these texts, last answer per gap wins. -> Map<n, { kind, body, raw }> */
function answerLines(texts) {
  const out = new Map();
  for (const t of texts || []) {
    for (const m of String(t || '').replace(/```[\s\S]*?```/g, '').matchAll(ANSWER_RE)) {
      const rest = m[2].trim();
      let kind = 'invalid'; let body = rest;
      let x;
      if ((x = RAN_RE.exec(rest))) { kind = 'ran'; body = x[1]; }
      else if ((x = CANNOT_RE.exec(rest))) { kind = 'cannot'; body = x[1]; }
      else if ((x = NOT_GAP_RE.exec(rest))) { kind = 'not-a-gap'; body = x[1]; }
      out.set(Number(m[1]), { kind, body: body.trim(), raw: rest });
    }
  }
  return out;
}

const { splitUnquoted } = require('./shell-split-unquoted.js');
const norm = (s) => String(s || '').replace(/`/g, '').replace(/\s+/g, ' ').trim();
const PATH_TOKEN_RE = /(?:[\w.-]+\/)*[\w.-]+\.(?:m?[jt]sx?|cjs|sh|py|json|ya?ml|sql)\b/g;
/** File basenames a text names (`scripts/lib/x.mjs` -> `x.mjs`). */
function fileNames(text) { return new Set([...String(text || '').matchAll(PATH_TOKEN_RE)].map((m) => m[0].split('/').pop())); }
// A colocated test can prove a named source file without naming it literally.
function namesWantedFile(file, wanted) {
  if (wanted.has(file)) return true;
  const test = /^(.*)\.test\.(?:m?[jt]sx?|cjs)$/.exec(file);
  return !!test && [...wanted].some((name) => /\.(?:m?[jt]sx?|cjs)$/.test(name) && name.replace(/\.(?:m?[jt]sx?|cjs)$/, '') === test[1]);
}
/** Command segments of a shell command (split on && || ; |), each trimmed, a leading `cd x` dropped. */
function segments(cmd) {
  const t = norm(cmd);
  return splitUnquoted(t).map((s) => s.trim()).filter((s) => s && !/^cd\s/.test(s));
}

/**
 * PURE. Does `claimed` name a command that ran? It must start one segment of a successful Bash command after `from`,
 * be at least MIN_RAN_CMD chars, and (when the gap's check names files) name one of those files.
 * -> { ok: true, at: <index of the latest qualifying run> } | { ok: false, why }
 */
// Reading a file is not running its check (ship-check review: `ran cat scripts/x.test.mjs` was accepted).
// BRO-9434: staging, copying or touching a file names it without running it either.
const READ_ONLY_RE = /^(?:\w+=\S*\s+)*(?:(?:env|command)\s+)?(?:cat|less|more|head|tail|grep|rg|sed|awk|wc|ls|echo|printf|jq|diff|touch|chmod|cp|mv|rm|mkdir|git\s+(?:diff|log|show|status|grep|blame|add|commit|mv|rm|restore|checkout|stash)|node\s+(?:--check|-c)\b|npx\s+tsc)\b/;
// A test run piped through `| tail` exits 0 even when it fails; its output still says so.
const FAILED_OUTPUT_RE = /^# fail [1-9]\d*\s*$|^not ok \d+/m;
// BRO-9075 / BRO-9076: a claim is the command as typed into a chat line or a shell-quoted `--answer=`, so its quotes may be
// escaped (`\"`), curly (“ ”) or spread over lines, while the transcript holds the command as it ran. Compare on a key
// that ignores all of that: straight quotes, no backslash before a quote, no whitespace, no backticks.
const unsmart = (t) => String(t || '').replace(/[\u201C\u201D\u201E]/g, '"').replace(/[\u2018\u2019]/g, "'");
const unescapeQuotes = (t) => t.replace(/\\(["'])/g, '$1');
// Whitespace only matters between two word characters (`a b` is not `ab`); next to punctuation it is layout.
const cmdKey = (t) => unescapeQuotes(unsmart(t)).replace(/`/g, '').replace(/\s+/g, ' ').trim().replace(/ ?([^\w ]) ?/g, '$1');
// The claim must end where a token ends: `a.test.mjs` is not a run of `a.test.mjsx`.
const startsAtBoundary = (full, prefix) => full.startsWith(prefix) && (full.length === prefix.length || !/\w/.test(prefix.slice(-1)) || !/\w/.test(full[prefix.length]));
/** The command a claim names: the backticked part if it starts with one, without a trailing note, its first non-cd segment. */
function claimedCommand(claimed) {
  const t = unescapeQuotes(unsmart(claimed)).trim();
  const tick = /^`([^`]+)`/.exec(t);
  const body = (tick ? tick[1] : t).replace(/\s+\([^()]*\)\s*$/, '').replace(/[.,;:]+$/, '');
  return segments(body.replace(/^\$\s*/, ''))[0] || '';
}

const clip = (t, n = 110) => (t.length > n ? `${t.slice(0, n)}...` : t);
function commonPrefix(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }

function verifyRan(claimed, gap, events, from) {
  const c = claimedCommand(claimed);
  if (c.length < MIN_RAN_CMD) return { ok: false, why: `"${c}" is too short to name a command` };
  if (PLACEHOLDER_RE.test(c)) return { ok: false, why: 'it is the template, not a command' };
  if (READ_ONLY_RE.test(c)) return { ok: false, why: `"${c.slice(0, 40)}" reads a file, it does not run the check` };
  const wanted = fileNames(`${gap.check} ${gap.what}`);
  const key = cmdKey(c);
  const results = new Map();
  for (const e of events) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  let closest = ''; let closestLen = 0; let namedOnly = null;
  // Latest qualifying run (BRO-7887): `at` is what the ran-before-last-edit check compares against later edits.
  for (let i = events.length - 1; i > from; i--) {
    const e = events[i];
    if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash') continue;
    const r = results.get(e.id);
    if (!r || r.isError || FAILED_OUTPUT_RE.test(String(typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')))) continue;
    for (const seg of segments(e.input?.command)) {
      const sk = cmdKey(seg);
      if (!startsAtBoundary(sk, key)) {
        const n = commonPrefix(sk, key);
        if (n > closestLen) { closestLen = n; closest = seg; }
        continue;
      }
      // The claim starts a segment that really ran. The files the check wants may sit past where the claim stops, so judge
      // them on the whole segment that ran, not on the claim's text (BRO-9075).
      const ran = fileNames(seg);
      if (!wanted.size || [...ran].some((f) => namesWantedFile(f, wanted))) return { ok: true, at: i };
      namedOnly = namedOnly || { seg, ran };
    }
  }
  if (namedOnly) {
    const ran = [...namedOnly.ran].slice(0, 4).join(', ') || 'no file';
    return { ok: false, why: `that command ran, but it names none of the files the check names (${[...wanted].slice(0, 3).join(', ')}); the run names ${ran}: "${clip(namedOnly.seg)}"` };
  }
  const near = closest && closestLen >= Math.min(key.length, 10) ? ` The closest command that ran: "${clip(closest)}".` : '';
  const claimMisses = wanted.size && ![...fileNames(c)].some((f) => namesWantedFile(f, wanted));
  const lead = claimMisses ? `the command names none of the files the check names (${[...wanted].slice(0, 3).join(', ')}), and ` : '';
  return { ok: false, why: `${lead}no successful command after the skeptic run starts with it (a run whose output shows failing tests does not count).${near}` };
}

const TEST_FILE_RE = /\.(?:test|spec)\.(?:m?[jt]sx?|cjs)$/;
// A segment that runs tests: node (--test or the file itself), a test runner, or npm test.
const TEST_RUN_RE = /^(?:\w+=\S*\s+)*(?:node\s|npx\s+(?:vitest|jest|playwright|tsx|mocha)\b|npm\s+(?:test|run\s+test[\w:-]*)\b|bun\s+test\b|vitest\b|jest\b)/;
/**
 * PURE (BRO-9434). Does this reason cite a test file that pins the gap and ran green after `from`? "not a gap: the
 * schedule is pinned by x.test.mjs, which passed" is a proof, not a deferral, even though it says "schedule".
 * The cited test must be one the gap names (or the colocated test of a file it names) when the gap names files, and the
 * run must be a test invocation (not cat/git add) that succeeded with no failing-test output.
 * -> { ok: true, at } | { ok: false }
 */
function citesPassingTest(reason, gap, events, from) {
  const r0 = String(reason || '').trim();
  if (r0.length < MIN_REASON || PLACEHOLDER_RE.test(r0)) return { ok: false };
  const wanted = fileNames(`${gap?.check || ''} ${gap?.what || ''}`);
  const cited = [...fileNames(r0)].filter((f) => TEST_FILE_RE.test(f) && (!wanted.size || namesWantedFile(f, wanted)));
  if (!cited.length) return { ok: false };
  const results = new Map();
  for (const e of events) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  for (let i = events.length - 1; i > from; i--) {
    const e = events[i];
    if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash') continue;
    const r = results.get(e.id);
    if (!r || r.isError || FAILED_OUTPUT_RE.test(String(typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')))) continue;
    for (const seg of segments(e.input?.command)) {
      if (READ_ONLY_RE.test(seg) || !TEST_RUN_RE.test(seg)) continue;
      const ran = fileNames(seg);
      if (cited.some((f) => ran.has(f))) return { ok: true, at: i };
    }
  }
  return { ok: false };
}

/**
 * PURE. Which material gaps of the latest skeptic report have no acceptable answer?
 * @param events walkTranscript events
 * @param firstIdx index of the first skeptic run of this ship-check (commands are credited from here)
 * @param lastIdx index of the latest skeptic run (its list is the one to answer; answers come after it)
 * @param reportText that run's output
 * @param lastMessage the closing message (not yet in the transcript when a Stop hook runs)
 * @param editIndices (BRO-7887, optional) indices of code edits: skeptic-review-stop.mjs codeEditIndices(events, -1),
 *   the one edit matcher the Stop gate uses. With it, `ranBeforeLastEdit` lists accepted "ran" answers whose latest
 *   crediting run is older than a later code edit anywhere in `events` (the proof predates the code it covers; the
 *   owner's audit test: "ran before the session's last edit"). Any code edit counts, not only files the gap names: the
 *   gap names a test, the edit is to the code under it. ADVISORY (CLAUDE.md rule 19): it never moves a gap to
 *   `unanswered`. Without editIndices it is null (not measured).
 * @param checkOf (BRO-8998, optional) check text -> { status, check } from skeptic-check-validate.js validateCheck. A
 *   repaired check replaces the listed one; a gap whose check is dropped (no such file or flag, or an unsafe write) is
 *   listed in `unrunnable` and never in `unanswered`, so a report printed before validation existed cannot block alone.
 * -> { report, answered: number[], unanswered: [{ n, what, check, why }], unrunnable: number[], ranBeforeLastEdit: number[]|null }
 */
function evaluateGapAnswers(events, { firstIdx, lastIdx, reportText, lastMessage = '', editIndices = null, checkOf = null }) {
  const report = parseSkepticReport(reportText);
  const measured = Array.isArray(editIndices);
  if (report.verdict !== 'gaps') return { report, answered: [], unanswered: [], unrunnable: [], ranBeforeLastEdit: measured ? [] : null };
  const texts = [];
  for (const e of events.slice(lastIdx + 1)) {
    if (e.kind === 'assistant_text') texts.push(e.text);
    // Answers passed to `review-coverage.mjs --record --answer='GAP n: ...'`. Chat text can be missing from the session
    // transcript (BRO-7872's own answers never reached it); a tool command always does.
    else if (e.kind === 'assistant_tool_use' && e.name === 'Bash') texts.push(...answerArgs(e.input?.command));
  }
  texts.push(String(lastMessage || ''));
  const answers = answerLines(texts);
  const lastEdit = measured && editIndices.length ? Math.max(...editIndices) : -1;
  const answered = [];
  const unanswered = [];
  const ranBeforeLastEdit = [];
  const unrunnable = [];
  for (const listed of report.gaps) {
    let g = listed;
    const a = answers.get(g.n);
    let dropped = false;
    if (checkOf && g.check) {
      const v = checkOf(g.check);
      if (v && v.status === 'dropped') { if (!a) { unrunnable.push(g.n); continue; } dropped = true; }
      else if (v && v.status === 'repaired') g = { ...g, check: v.check };
    }
    let why = null;
    if (!a) why = 'no answer';
    else if (a.kind === 'ran') {
      const v = verifyRan(a.body, g, events, firstIdx);
      if (!v.ok) why = `"ran" not accepted: ${v.why}`;
      else if (measured && lastEdit > v.at) ranBeforeLastEdit.push(g.n);
    }
    else if (a.kind === 'cannot' || a.kind === 'not-a-gap') {
      // BRO-9434: the reviewer's own check cannot run (dropped), so any written reason answers it; a reason citing a test
      // that ran green is a proof whatever words it uses. Otherwise the concrete-reason rule (no schedule-only deferral).
      // A dropped check's gap does not block unanswered (it is `unrunnable`), so answering it must not make it block.
      const body = a.body.trim();
      const cite = dropped || concreteReason(body) ? null : citesPassingTest(body, g, events, firstIdx);
      const ok = (dropped && body.length >= MIN_REASON && !PLACEHOLDER_RE.test(body)) || concreteReason(body) || Boolean(cite?.ok);
      if (ok && cite?.ok && measured && lastEdit > cite.at) ranBeforeLastEdit.push(g.n);
      if (!ok) why = `reason not accepted (15+ chars, concrete; a schedule-only reason like "next cron run" is not one, unless it cites the gap's test file and that test ran green after the skeptic run): "${a.body.slice(0, 80)}"`;
    }
    else why = `"${a.raw.slice(0, 60)}" is not one of the three answer forms`;
    if (why) unanswered.push({ ...g, why }); else answered.push(g.n);
  }
  return { report, answered, unanswered, unrunnable, ranBeforeLastEdit: measured ? ranBeforeLastEdit : null };
}

/** PURE (BRO-7887). The advisory line for ranBeforeLastEdit, '' when there is nothing to say. */
function ranBeforeLastEditAdvice(ns) {
  if (!ns || !ns.length) return '';
  return `advisory: gap(s) ${ns.join(', ')} were answered "ran ..." with a run older than the last code edit, so the proof predates the code it covers. Re-run that command now and answer again.`;
}

/** PURE. The instruction block shown wherever unanswered gaps stop a pass. */
function answerInstructions(unanswered) {
  return [
    ...unanswered.map((g) => `  - gap ${g.n}: ${g.what.slice(0, 160)}${g.check ? `\n      check: ${g.check.slice(0, 200)}` : ''}\n      (${g.why})`),
    'Answer each one after the skeptic report, as an argument to the record command (chat text can be missing from the transcript):',
    '  node scripts/lib/review-coverage.mjs --record --answer=\'GAP 1: ...\' --answer=\'GAP 2: ...\'',
    'Each answer is one of:',
    '  GAP <n>: ran <the command you ran>             (it must have succeeded and name a file the check names, or its matching test file)',
    '  GAP <n>: cannot run here: <concrete reason>    (real email, real money, the owner\'s device; not "next cron run")',
    '  GAP <n>: not a gap: <why the reviewer is wrong>   (citing a test file that ran green proves it, e.g. "pinned by x.test.mjs, which passed")',
  ].join('\n');
}

/**
 * PURE. Skeptic outcomes over a whole session, for the retro row and the digest.
 * isSkepticCall(command) decides what a run is. It is required: pass review-coverage.mjs isSkepticReviewCall, the one
 * matcher the coverage gate uses. A looser text pattern here counted heredocs that only MENTION the reviewer (a test file
 * written with `cat > x <<EOF`) as failed runs: BRO-7872's own session recorded 4 runs / 3 errors for 1 real run.
 * codeEditIndices(events, from) is required too (BRO-7887): pass skeptic-review-stop.mjs codeEditIndices, the Stop gate's
 * edit matcher, for the same reason (a weaker default here would count edits differently from the gate).
 * -> { runs, gapsFound, gapsAnswered, gapsRanBeforeLastEdit, errors }
 *    runs = every skeptic --ship-check invocation (errors = those with no verdict); gapsFound = material gaps in the LAST report;
 *    gapsAnswered = how many of those have an accepted answer; gapsRanBeforeLastEdit = accepted "ran" answers whose run
 *    is older than the session's last code edit (advisory); errors = UNAVAILABLE reports.
 */
function skepticStats(events, { isSkepticCall, codeEditIndices, lastMessage = '', checkOf = null } = {}) {
  if (typeof isSkepticCall !== 'function') throw new TypeError('skepticStats: pass isSkepticCall (review-coverage.mjs isSkepticReviewCall)');
  if (typeof codeEditIndices !== 'function') throw new TypeError('skepticStats: pass codeEditIndices (skeptic-review-stop.mjs codeEditIndices)');
  const results = new Map();
  for (const e of events || []) if (e.kind === 'tool_result') results.set(e.tool_use_id, e);
  let runs = 0; let errors = 0; let first = -1; let last = -1; let lastText = '';
  (events || []).forEach((e, i) => {
    if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash' || !isSkepticCall(String(e.input?.command || ''))) return;
    const r = results.get(e.id);
    const text = r && !r.isError ? String(typeof r.content === 'string' ? r.content : JSON.stringify(r.content ?? '')) : '';
    const v = parseSkepticReport(text).verdict;
    runs++; // every invocation; one that printed no verdict (UNAVAILABLE, crash, cut output) is also an error
    if (v !== 'gaps' && v !== 'clean') { errors++; return; }
    if (first < 0) first = i;
    last = i; lastText = text;
  });
  if (last < 0) return { runs, gapsFound: 0, gapsAnswered: 0, gapsRanBeforeLastEdit: 0, gapsUnrunnable: 0, errors };
  // BRO-8998: the same check validation the land gate uses, so a gap whose check was dropped is not counted as ignored.
  const { validateCheck, sessionRoot } = require('./skeptic-check-validate.js');
  const ev = evaluateGapAnswers(events, { firstIdx: first, lastIdx: last, reportText: lastText, lastMessage, editIndices: codeEditIndices(events, -1), checkOf: checkOf || ((c) => validateCheck(c, { root: sessionRoot() })) });
  return { runs, gapsFound: ev.report.count, gapsAnswered: ev.answered.length, gapsRanBeforeLastEdit: ev.ranBeforeLastEdit.length, gapsUnrunnable: ev.unrunnable.length, errors };
}

module.exports = {
  SCHEDULE_ONLY_REASON_RE, REAL_COST_REASON_RE, concreteReason,
  parseSkepticReport, answerLines, answerArgs, verifyRan, citesPassingTest, evaluateGapAnswers, ranBeforeLastEditAdvice, answerInstructions, skepticStats,
};
