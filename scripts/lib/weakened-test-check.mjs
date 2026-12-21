// BRO-8771: flag a landing that weakens or deletes an existing test to get green.
//
// Pure analysis of a `git diff -U0 -M` patch (analyzeDiff), the reason-line rule
// (findReason), and the advisory the land preflight prints (testWeakeningWarning).
// Advisory only (CLAUDE.md rule 19): it never blocks. It reports, it does not judge:
// the fix is a one-line `TEST-CHANGE: <why>` in a commit message of the landing.
//
// What counts (test files only, see isTestFile):
//   deleted-test-file     a test file is deleted (a rename is not a deletion)
//   skip-added            .skip / .only / .todo / xit / xdescribe / `{ skip: ... }` added
//   assertions-removed    a file loses more assertion lines than it gains
//   assertion-loosened    a removed assertion is replaced, in the same hunk, by a weaker
//                         matcher (strict equality -> truthy/contains) or by a different
//                         expected number
// Exempt: a test whose subject file is deleted in the same diff (stem match, not a generic stem like index).
// Assertions are counted per hunk (a removal in one hunk is not hidden by an addition elsewhere).
// Tested by scripts/lib/weakened-test-check.test.mjs (requires this real module, rule 15).

import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REASON_MIN_CHARS = 15;

const TEST_FILE_RE = /(?:\.(?:test|spec)\.[cm]?[jt]sx?$)|(?:(?:^|\/)__tests__\/)|(?:(?:^|\/)tests?\/.*\.[cm]?[jt]sx?$)|(?:(?:^|\/)scripts\/test-[^/]*\.[cm]?js$)/;
export const isTestFile = (p) => TEST_FILE_RE.test(p || '');

const ASSERT_RE = /(?<![\w.$])(?<!function\s)(?:assert(?:\.\w+)?|expect|t\.(?:is|not|ok|equal|deepEqual|true|false|throws|regex))\s*\(/;
const STRONG_RE = /(?<!not)(?:strictEqual|deepStrictEqual|deepEqual)|assert\.equal|(?<!\.not)\.(?:toBe|toEqual|toStrictEqual|toHaveLength)\(|t\.(?:is|equal|deepEqual)\(/;
const LOOSE_RE = /(?:assert\.ok\(|assert\(|\.toBeTruthy\(|\.toBeDefined\(|\.toContain\(|\.toMatch\(|\.toBeGreaterThan|\.toBeLessThan|\.not\.toBe|notStrictEqual|t\.ok\()/;
const SKIP_RE = /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\b|\b(?:xit|xdescribe|xtest)\s*\(|\bt\.skip\s*\(|\b(?:it|test|describe)\s*\(.*\{\s*(?:skip|todo)\s*:/;
const NUM_RE = /(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])/g;

const GENERIC_STEMS = new Set(['index', 'main', 'utils', 'util', 'helpers', 'types', 'common', 'config']);
const stem = (p) => String(p).split('/').pop().replace(/\.(?:test|spec)(?=\.)/, '').replace(/^test-/, '').replace(/\.[^.]+$/, '');

/** Split a `git diff -U0` patch into files with status, path and per-hunk -/+ lines. */
export function parsePatch(patch) {
  const files = [];
  let f = null;
  let h = null;
  let inHeader = false;
  for (const line of String(patch || '').split('\n')) {
    if (line.startsWith('diff --git ')) {
      f = { path: '', oldPath: '', deleted: false, added: false, renamed: false, hunks: [] };
      files.push(f);
      h = null;
      inHeader = true;
      const m = line.match(/ b\/(.+)$/);
      if (m) f.path = m[1];
      continue;
    }
    if (!f) continue;
    if (inHeader) {
      if (line.startsWith('deleted file mode')) f.deleted = true;
      else if (line.startsWith('new file mode')) f.added = true;
      else if (line.startsWith('rename from ')) { f.renamed = true; f.oldPath = line.slice(12); }
      else if (line.startsWith('rename to ')) f.path = line.slice(10);
      else if (line.startsWith('--- a/')) f.oldPath = f.oldPath || line.slice(6);
      else if (line.startsWith('+++ b/')) f.path = line.slice(6);
      else if (line.startsWith('@@')) { inHeader = false; h = { removed: [], added: [] }; f.hunks.push(h); }
      continue;
    }
    if (line.startsWith('@@')) { h = { removed: [], added: [] }; f.hunks.push(h); continue; }
    if (!h) continue;
    if (line.startsWith('-')) h.removed.push(line.slice(1));
    else if (line.startsWith('+')) h.added.push(line.slice(1));
  }
  for (const x of files) if (x.deleted && !x.oldPath) x.oldPath = x.path;
  return files;
}

const numbers = (s) => (s.match(NUM_RE) || []).join(',');

/** One assertion pair: did the replacement weaken it? -> reason string | null */
function loosened(oldLine, newLine) {
  if (STRONG_RE.test(oldLine) && LOOSE_RE.test(newLine) && !STRONG_RE.test(newLine)) return 'strict equality replaced by a looser check';
  if (STRONG_RE.test(oldLine) && STRONG_RE.test(newLine)) {
    const a = numbers(oldLine);
    const b = numbers(newLine);
    if (a && b && a !== b) return `expected value changed (${a} -> ${b})`;
  }
  return null;
}

/** patch text -> [{ kind, file, detail }] (empty when nothing weakens a test). */
export function analyzeDiff(patch) {
  const files = parsePatch(patch);
  const deletedStems = new Set(files.filter((x) => x.deleted && !isTestFile(x.oldPath)).map((x) => stem(x.oldPath)));
  const out = [];
  for (const f of files) {
    const target = f.deleted ? f.oldPath : f.path;
    if (!isTestFile(target)) continue;
    if (deletedStems.has(stem(target)) && !GENERIC_STEMS.has(stem(target))) continue; // its subject was deleted too
    if (f.deleted) { out.push({ kind: 'deleted-test-file', file: target, detail: 'test file deleted' }); continue; }
    if (f.added) continue;
    let netRemoved = 0;
    const seen = new Set();
    for (const h of f.hunks) {
      const ra = h.removed.filter((l) => ASSERT_RE.test(l));
      const aa = h.added.filter((l) => ASSERT_RE.test(l));
      if (ra.length > aa.length) netRemoved += ra.length - aa.length;
      for (const l of h.added) if (SKIP_RE.test(l) && !seen.has(l)) { seen.add(l); out.push({ kind: 'skip-added', file: f.path, detail: l.trim().slice(0, 100) }); }
      if (ra.length === aa.length) for (let i = 0; i < ra.length; i++) {
        const why = loosened(ra[i], aa[i]);
        if (why) out.push({ kind: 'assertion-loosened', file: f.path, detail: `${why}: ${aa[i].trim().slice(0, 100)}` });
      }
    }
    if (netRemoved > 0) out.push({ kind: 'assertions-removed', file: f.path, detail: `${netRemoved} more assertion line(s) removed than added in a hunk` });
  }
  return out;
}

/** Commit messages (string or array) -> the TEST-CHANGE reason, or null. */
export function findReason(messages) {
  const text = Array.isArray(messages) ? messages.join('\n') : String(messages || '');
  const m = text.match(new RegExp(`^[ \\t]*TEST-CHANGE:[ \\t]*(\\S.{${REASON_MIN_CHARS - 1},})$`, 'm'));
  return m ? m[1].trim() : null;
}

/** diff + messages -> { flagged, findings, reason }. flagged = findings with no reason line. */
export function evaluate({ diff, messages }) {
  const findings = analyzeDiff(diff);
  const reason = findReason(messages);
  return { flagged: findings.length > 0 && !reason, findings, reason };
}

function git(cwd, args) {
  const r = require('./git-proc-guard.js').runGit('git', args, { cwd, encoding: 'utf8', timeout: 15000, maxBuffer: 64 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : null;
}

/** Land-preflight advisory (rule 19, never blocks). -> string | null. Fails open. */
export function testWeakeningWarning({ root, src = 'HEAD', base = 'origin/main', env = process.env }) {
  try {
    if (env.TEST_WEAKENING_DISABLE === '1') return null;
    const diff = git(root, ['-c', 'core.quotepath=off', 'diff', '-U0', '-M', '--no-color', `${base}...${src}`]);
    if (diff === null) return null; // no merge-base (shallow clone) or bad ref: skip, not error
    const messages = git(root, ['log', `${base}..${src}`, '--format=%B']) || '';
    const v = evaluate({ diff, messages });
    if (!v.flagged) return null;
    const shown = v.findings.slice(0, 5).map((x) => `${x.kind} in ${x.file} (${x.detail})`).join('; ') + (v.findings.length > 5 ? `; +${v.findings.length - 5} more` : '');
    return `this land weakens existing tests: ${shown}. If the change is intended, add a line to a commit message of the land: "TEST-CHANGE: <why the test changed, 15+ chars>" (BRO-8771). Advisory only.`;
  } catch {
    return null;
  }
}

/** Locked VERIFY commands of the cards named (BRO-N) in the landing's messages. Fails open: [] on any problem. */
export function defaultLockLookup(ids, env = process.env) {
  try {
    if (!ids.length || !(env.LINEAR_API_KEY || env.CLAUDE_CODE_REMOTE)) return [];
    const r = spawnSync(process.execPath, [path.join(HERE, 'locked-verify-lookup.js'), ...ids], { encoding: 'utf8', timeout: 5000, env });
    if (r.status !== 0) return [];
    const out = JSON.parse(r.stdout || '[]');
    return Array.isArray(out) ? out : [];
  } catch {
    return [];
  }
}

/**
 * BRO-9010 land-preflight advisory (rule 19, never blocks): a test that the card's LOCKED VERIFY runs
 * is weakened, with no `TEST-CHANGE:` reason line. -> string | null. Fails open.
 */
export function lockedVerifyWeakeningWarning({ root, src = 'HEAD', base = 'origin/main', env = process.env, lookup = defaultLockLookup }) {
  try {
    if (env.TEST_WEAKENING_DISABLE === '1') return null;
    const diff = git(root, ['-c', 'core.quotepath=off', 'diff', '-U0', '-M', '--no-color', `${base}...${src}`]);
    if (diff === null) return null;
    const messages = git(root, ['log', `${base}..${src}`, '--format=%B']) || '';
    const v = evaluate({ diff, messages });
    if (!v.flagged) return null;
    const ids = [...new Set(messages.match(/\bBRO-\d+\b/g) || [])].slice(0, 5);
    const { weakenedUnderLock } = require('./locked-verify.js');
    const hit = weakenedUnderLock(v.findings, lookup(ids, env));
    if (!hit.length) return null;
    const shown = hit.slice(0, 5).map((x) => `${x.kind} in ${x.file} (${x.detail})`).join('; ');
    return `this land weakens a test that a card's LOCKED VERIFY runs: ${shown}. Add a line to a commit message of the land: "TEST-CHANGE: <why the test changed, 15+ chars>" (BRO-9010). Advisory only; blocking is not armed.`;
  } catch {
    return null;
  }
}
