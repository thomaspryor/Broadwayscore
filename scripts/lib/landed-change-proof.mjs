// BRO-7790: daily landed-change proof audit. Every code commit on main (cloud, Mac, Codex, bots) is checked against
// evidence the session did not produce itself: an Actions run that contains the commit and runs the changed file, or a
// READY Vercel production deploy that contains it. Session Stop gates (live-run-stop.mjs) only see cloud sessions and
// grade their own homework; this audit is the independent denominator.
//
// Pure functions only. The CLI (scripts/landed-change-proof-audit.js) does the git / GitHub / Vercel I/O.
// Owner number: digestLine(), folded into the morning digest (send-morning-digest.js).
//
// Verdicts, worst first (a commit takes the worst verdict of its non-exempt files):
//   failed     a run of a workflow that runs the file, containing the commit, failed and none succeeded
//   failed_preexisting  like failed, but every failing workflow was already red on its own latest earlier main run
//              (BRO-7804): the commit touched an already-failing check, it did not break it
//   not_run    a workflow runs the file, and no run containing the commit has finished since it landed
//   unknown    the evidence could not be read (runs API / deploy lookup failed). Missing data is never 'proven'.
//   no_signal  code nothing independent runs (hooks, gates, scripts no workflow runs)
//   waiting    only scheduled (cron) runs succeeded: it ran, but nobody dispatched it on purpose
//   deployed   site code inside the live READY production deploy
//   proven     a non-cron run containing the commit, of a workflow that runs the file, succeeded
//   exempt     tests, docs, data, memory
import { workflowScriptIndex } from './live-run-stop.mjs';
import { isUsageOnlyOutput } from './usage-output.mjs';

export { workflowScriptIndex, isUsageOnlyOutput };
export const VERDICT_ORDER = ['failed', 'not_run', 'failed_preexisting', 'unknown', 'no_signal', 'waiting', 'deployed', 'proven', 'exempt'];
export const LEDGER_PATH = 'data/audit/landed-change-proof.jsonl';

/** PURE. Where a commit came from: 'cloud' | 'codex' | 'mac' | 'none'. */
export function sourceOf({ authorName = '', authorEmail = '', body = '' } = {}) {
  if (/^Claude-Session:\s*\S/m.test(body)) return 'cloud';
  // Codex runner commits carry no trailer; the author and the body line "Worked by the daily Codex runner" mark them.
  if (/codex/i.test(authorEmail) || /codex/i.test(authorName) || /^Codex[\w-]*:\s*\S/m.test(body) || /\bCodex runner\b/i.test(body)) return 'codex';
  // Cloud sessions commit as Claude <noreply@anthropic.com>; a few land without the Claude-Session trailer.
  if (/noreply@anthropic\.com/i.test(authorEmail) && /^Claude$/i.test(authorName)) return 'cloud';
  if (/\[bot\]|github-actions|^GitHub Action$/i.test(authorName) || /noreply@github\.com|action@github\.com/i.test(authorEmail)) return 'none';
  // Mac sessions and the owner commit under the owner's git identity (Claude on the Mac adds a Co-Authored-By trailer).
  return 'mac';
}

const EXEMPT_RE = /(?:^|\/)(?:tests?|__tests__|fixtures?|__snapshots__)\/|\.(?:test|spec)\.\w+$|\.(?:md|txt|png|jpe?g|webp|gif|svg|ico|csv)$|^(?:data|public|memory|cloud-memory|docs|\.claude\/commands|\.claude\/skills|review-texts)\//;
// Static lib data (json) is exempt only when no workflow script loads it (checked after libIndex).
const LIB_JSON_RE = /^scripts\/lib\/[\w-]+\.json$/;
const HOOK_RE = /^\.claude\/(?:hooks|settings)|^\.husky\/|^scripts\/lib\/[\w-]*(?:-stop|-gate|review-gate|review-coverage|transcript-scan)\.m?js$|^\.claude\/[\w-]+\.(?:sh|mjs|js|json)$/;
const SRC_RE = /^src\/|^(?:next\.config\.js|tailwind\.config\.\w+|postcss\.config\.\w+|tsconfig\.json|package(?:-lock)?\.json|vercel\.json|middleware\.ts)$/;

/**
 * PURE. True when a unified diff (git show -U0 output for one file) changes only comment or blank lines.
 * A deleted file counts too: a workflow that no longer exists has nothing left to run. An empty patch is false.
 */
export function isCommentOnlyPatch(patch, fileText = null) {
  const text = String(patch || '');
  if (/^deleted file mode/m.test(text) && !/^new file mode/m.test(text)) return true; // a type change (symlink <-> file) shows both
  // Content lines only: skip the header block (everything before the first hunk), never a content line that starts with -- or ++.
  const lines = text.split('\n');
  const firstHunk = lines.findIndex((l) => l.startsWith('@@'));
  if (firstHunk < 0) return false;
  const body = lines.slice(firstHunk);
  const changed = body.filter((l) => /^[+-]/.test(l));
  if (!changed.length || !changed.every((l) => /^[+-]\s*(#.*)?$/.test(l))) return false;
  // With -U0 a '#' line may sit inside a block scalar (github-script, Markdown body, heredoc) where it is content, not a comment.
  // Only a plain comment between YAML keys, or inside a run: shell block, changes nothing. No file text = cannot tell = false.
  if (fileText == null) return false;
  const fl = String(fileText).split('\n');
  const inBlock = new Array(fl.length + 2).fill(false); // 1-based new-file line -> inside a non-run block scalar
  for (let i = 0; i < fl.length; i++) {
    const m = fl[i].match(/^(\s*)(?:-\s+)?([\w.-]+):\s*[|>][+-]?\d*\s*(?:#.*)?$/);
    if (!m || m[2] === 'run') continue;
    const ind = m[1].length;
    for (let j = i + 1; j < fl.length; j++) {
      if (fl[j].trim() !== '' && fl[j].match(/^\s*/)[0].length <= ind) break;
      inBlock[j + 1] = true;
    }
  }
  for (const h of body.filter((l) => l.startsWith('@@'))) {
    const m = h.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
    if (!m) return false;
    const start = Number(m[1]);
    const n = m[2] === undefined ? 1 : Number(m[2]);
    // added lines start..start+n-1; a pure deletion sits between start and start+1
    const lo = n === 0 ? start : start;
    const hi = n === 0 ? start + 1 : start + n - 1;
    for (let k = lo; k <= hi; k++) if (inBlock[k]) return false;
  }
  return true;
}

/**
 * PURE. Classify one changed path. -> { kind: 'workflow'|'script'|'lib'|'src'|'hook'|'other'|'exempt', workflows: [] }
 * index: workflowScriptIndex(); libIndex: libWorkflowIndex().
 */
export function classifyPath(file, { index = new Map(), libIndex = new Map() } = {}) {
  const f = String(file || '');
  const wf = f.match(/^\.github\/workflows\/([^/]+\.ya?ml)$/);
  if (wf) return { kind: 'workflow', workflows: [wf[1]] };
  if (index.has(f)) return { kind: 'script', workflows: index.get(f) };
  if (EXEMPT_RE.test(f)) return { kind: 'exempt', workflows: [] };
  if (HOOK_RE.test(f)) return { kind: 'hook', workflows: [] };
  if (libIndex.has(f)) return { kind: 'lib', workflows: libIndex.get(f) };
  if (LIB_JSON_RE.test(f)) return { kind: 'exempt', workflows: [] };
  if (SRC_RE.test(f)) return { kind: 'src', workflows: [] };
  return { kind: 'other', workflows: [] };
}

const IMPORT_RE = /(?:require\(\s*|from\s+|import\(\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
/** PURE. Relative imports in a source text, resolved against its repo path (extension added when missing). */
export function relativeImports(fromPath, text, exists = () => true) {
  const dir = fromPath.split('/').slice(0, -1);
  const out = new Set();
  for (const m of String(text || '').matchAll(IMPORT_RE)) {
    const parts = [...dir];
    for (const seg of m[1].split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
    const base = parts.join('/');
    const cand = [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, `${base}.ts`, `${base}/index.js`].find((c) => /\.\w+$/.test(c) && exists(c));
    if (cand) out.add(cand);
  }
  return [...out];
}

/** PURE. lib path -> [workflows] for files a workflow script imports, 2 levels deep (same depth BRO-7738 measured). */
export function libWorkflowIndex(index, readFile, exists = () => true) {
  const out = new Map();
  const add = (lib, wfs) => { if (index.has(lib)) return; const s = out.get(lib) || new Set(); wfs.forEach((w) => s.add(w)); out.set(lib, s); };
  for (const [script, wfs] of index) {
    let level = [script];
    for (let depth = 0; depth < 2; depth++) {
      const next = [];
      for (const f of level) {
        let text = '';
        try { text = readFile(f) || ''; } catch { continue; }
        for (const dep of relativeImports(f, text, exists)) { add(dep, wfs); next.push(dep); }
      }
      level = next;
    }
  }
  return new Map([...out].map(([k, v]) => [k, [...v]]));
}

/**
 * PURE. Evidence for one file of a landed commit.
 * runs: [{ workflow, event, conclusion, headSha }] (completed runs on main); posOf: Map sha -> position on main
 * (higher = newer). A run contains the commit when its head is at or after the commit on main's linear history.
 * isDeployed(sha) -> true | false | null (null = could not tell).
 */
export function fileVerdict(file, commitSha, { cls, runs, runsFor = null, runsOk = true, incomplete = new Set(), posOf, headPos = posOf, isDeployed = () => null, ranWork = () => true, commentOnly = () => false }) {
  const { kind, workflows } = cls;
  if (kind === 'exempt') return { file, kind, verdict: 'exempt' };
  // BRO-9099: a workflow file whose diff in this commit only adds, removes or edits comment/blank lines changes no
  // behavior, so no run can prove it (a never-run-ok marker line is the usual case). Nothing to run, nothing to card.
  if (kind === 'workflow' && commentOnly(file, commitSha) === true) return { file, kind, verdict: 'exempt' };
  if (kind === 'hook' || kind === 'other') return { file, kind, verdict: 'no_signal' };
  if (kind === 'src') {
    const d = isDeployed(commitSha);
    return { file, kind, verdict: d === true ? 'deployed' : d === false ? 'not_run' : 'unknown' };
  }
  if (!runsOk) return { file, kind, verdict: 'unknown', workflows };
  const at = posOf.get(commitSha);
  if (at === undefined) return { file, kind, verdict: 'unknown', workflows };
  // runsFor(workflow) may fetch lazily (the CLI's API budget): stop at the first workflow with a non-cron green run.
  const listFor = runsFor || ((w) => (runs || []).filter((r) => r.workflow === w));
  // Run heads must be on main's first-parent line (headPos): a side commit a merge brought in shares the merge's
  // position, so a run on one branch commit would otherwise 'contain' a later commit of the same branch.
  const contains = (r) => headPos.has(r.headSha) && headPos.get(r.headSha) >= at;
  const mine = [];
  for (const w of workflows) {
    mine.push(...listFor(w).filter(contains));
    if (mine.some((r) => r.conclusion === 'success' && r.event !== 'schedule' && ranWork(r) !== false)) break;
  }
  // ranWork(run): false when every job of a green run was skipped (an if: or path filter ran nothing). The CLI reads
  // the run's jobs; step-level skips inside a job that ran are not visible to this check.
  // Lazy: ranWork may cost an API call, so stop at the first run that did work.
  const green = mine.filter((r) => r.conclusion === 'success');
  const manual = green.filter((r) => r.event !== 'schedule').find((r) => ranWork(r) !== false);
  if (manual) return { file, kind, verdict: 'proven', workflows, run: manual.id ?? null, event: manual.event };
  const sched = green.filter((r) => r.event === 'schedule').find((r) => ranWork(r) !== false);
  if (sched) return { file, kind, verdict: 'waiting', workflows, run: sched.id ?? null, event: 'schedule' };
  // A workflow whose run list could not be read in full (API error, or more runs than one query returns) never
  // yields not_run or failed: the missing page might hold the success.
  if (workflows.some((w) => incomplete.has(w))) return { file, kind, verdict: 'unknown', workflows };
  const isRed = (r) => r.conclusion === 'failure' || r.conclusion === 'timed_out';
  const bad = mine.find(isRed);
  if (bad) {
    // BRO-7804: red before the commit landed is not this commit's break. "Before" is a position on main's first-parent
    // line (the exact complement of `contains`), never a timestamp: committer dates are not landing times and runs on
    // other branches (the landing PR's own red run) must not excuse the failure. Judged per failing workflow: a file two
    // workflows run is excused only when each failing one was already red on its own latest earlier run.
    const earlierRed = (w) => {
      const done = listFor(w).filter((r) => headPos.has(r.headSha) && headPos.get(r.headSha) < at
        && (r.conclusion === 'success' || isRed(r)));
      if (!done.length) return null;
      const key = (r) => [headPos.get(r.headSha), String(r.createdAt || '')];
      const last = done.reduce((a, r) => { const [ap, ac] = key(a); const [rp, rc] = key(r); return rp > ap || (rp === ap && rc > ac) ? r : a; });
      return isRed(last) ? last : null;
    };
    const failing = [...new Set(mine.filter(isRed).map((r) => r.workflow))];
    const pre = failing.map(earlierRed);
    // A workflow of the file with no red run containing the commit (never ran, cancelled) is not covered by another
    // workflow's old red: stay 'failed' so it is still carded.
    if (pre.every(Boolean) && workflows.every((w) => failing.includes(w))) {
      return { file, kind, verdict: 'failed_preexisting', workflows, run: bad.id ?? null, event: bad.event, preRun: pre[0].id ?? null, preRuns: pre.map((r) => r.id ?? null) };
    }
    return { file, kind, verdict: 'failed', workflows, run: bad.id ?? null, event: bad.event };
  }
  return { file, kind, verdict: 'not_run', workflows };
}

export const worst = (verdicts) => verdicts.reduce((a, v) => (VERDICT_ORDER.indexOf(v) < VERDICT_ORDER.indexOf(a) ? v : a), 'exempt');

/**
 * PURE. One ledger row per commit. commit: { sha, landedAt, authorName, authorEmail, body, subject, files: [] }.
 */
export function auditCommit(commit, ctx) {
  const { index = new Map(), libIndex = new Map(), auditDay } = ctx;
  const files = (commit.files || []).map((f) => fileVerdict(f, commit.sha, { ...ctx, cls: classifyPath(f, { index, libIndex }) }));
  const verdict = worst(files.map((f) => f.verdict));
  return {
    auditDay,
    sha: commit.sha,
    landedAt: commit.landedAt,
    landedDay: String(commit.landedAt || '').slice(0, 10),
    source: sourceOf(commit),
    session: (String(commit.body || '').match(/^Claude-Session:\s*(\S+)/m) || [])[1] || null,
    subject: String(commit.subject || '').slice(0, 120),
    verdict,
    files: files.filter((f) => f.verdict !== 'exempt').slice(0, 25),
  };
}

/** PURE. YYYY-MM-DD n days before day. */
export const dayMinus = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) - n * 864e5).toISOString().slice(0, 10);

/**
 * PURE. BRO-7796: first day a --sha proof check (a card's VERIFY line) reads commits and runs from. A fixed 14-day
 * lookback made every filed VERIFY rot: two weeks after the card was filed its shas read "not found" and the card could
 * never pass, however well the work held. The window reaches back to the day before the earliest named commit landed
 * (timezone slack), never less than minDays and never more than maxDays (run lists grow with the window; at the cap the
 * day of slack is dropped).
 * commitDays: landing days (YYYY-MM-DD) of the named commits that could be resolved; anything else is ignored.
 */
export function shaLookbackStart(auditDay, commitDays = [], { minDays = 14, maxDays = 60 } = {}) {
  const floor = dayMinus(auditDay, minDays);
  const cap = dayMinus(auditDay, maxDays);
  const days = (commitDays || []).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))).map((d) => dayMinus(d, 1));
  const start = [floor, ...days].sort()[0];
  return start < cap ? cap : start;
}

/**
 * PURE. Rows to append. The ledger is append-only (never rewrite rows) and kept small: a commit that landed the day
 * before the audit always gets a row (the digest reads it); an older commit in the window gets one only when its
 * verdict changed since its last row. Never two rows for one sha on one audit day.
 */
export function newRows(existing, rows) {
  const seen = new Set(existing.map((r) => `${r.auditDay}|${r.sha}`));
  const last = new Map();
  for (const r of existing) if (!last.has(r.sha) || r.auditDay >= last.get(r.sha).auditDay) last.set(r.sha, r);
  return rows.filter((r) => {
    if (seen.has(`${r.auditDay}|${r.sha}`)) return false;
    if (r.marker || r.card) return true; // a carded row must reach the ledger, or the next night cards it again
    // A safe run or dispatch is the point of this audit and the dedupe for the next one: it must reach the ledger.
    if ((r.files || []).some((f) => f.safeRun || f.dispatch)) return true;
    if (r.landedDay === dayMinus(r.auditDay, 1)) return true;
    return !last.has(r.sha) || last.get(r.sha).verdict !== r.verdict;
  });
}

/** PURE. The row every audit run appends (even with no code commits), so the digest can tell "no changes" from "did not run". */
export const runMarker = (auditDay, extra = {}) => ({ auditDay, sha: '_run', landedDay: '', verdict: 'exempt', marker: 'audit-ran', ...extra });

/** PURE. Counts by verdict and by source, over code commits (exempt-only commits are not changes that went live). */
export function summarize(rows) {
  const code = rows.filter((r) => r.verdict !== 'exempt' && !r.marker);
  const by = (k) => code.reduce((m, r) => ((m[r[k]] = (m[r[k]] || 0) + 1), m), {});
  return { total: code.length, verdicts: by('verdict'), sources: by('source') };
}

/**
 * PURE. The owner's one plain line. Reads the latest audit's rows for commits that landed the day before it ran.
 * -> string | null (null when there is no audit to report).
 */
export function digestLine(ledgerRows, { now = new Date() } = {}) {
  if (!ledgerRows.length) return null;
  const latest = ledgerRows.reduce((a, r) => (r.auditDay > a ? r.auditDay : a), '');
  // Only today's audit describes "yesterday": an older one would print the day before yesterday as yesterday.
  if (latest !== now.toISOString().slice(0, 10)) return `Changes proven running: not measured this morning (the check last ran ${latest}).`;
  const day = dayMinus(latest, 1);
  const s = summarize(ledgerRows.filter((r) => r.auditDay === latest && r.landedDay === day));
  if (!s.total) return `Yesterday no code changes went live.`;
  const v = s.verdicts;
  const proven = (v.proven || 0) + (v.deployed || 0);
  const parts = [`${proven} proven running`];
  if (v.waiting) parts.push(`${v.waiting} only ran on their schedule`);
  if (v.failed) parts.push(`${v.failed} ran and failed`);
  if (v.failed_preexisting) parts.push(`${v.failed_preexisting} touched an already-failing check`);
  const selfRun = ledgerRows.filter((r) => r.auditDay === latest && r.landedDay === day && r.verdict === 'not_run'
    && (r.files || []).some((f) => f.safeRun?.ok)).length;
  if (v.not_run) parts.push(`${v.not_run} not run since landing${selfRun ? ` (${selfRun} run by the check itself and passed)` : ''}`);
  if (v.no_signal) parts.push(`${v.no_signal} with nothing that runs them on their own`);
  if (v.unknown) parts.push(`${v.unknown} could not be checked`);
  return `Yesterday ${s.total} code change${s.total === 1 ? '' : 's'} went live: ${parts.join(', ')}.`;
}

/** PURE. True when the ledger holds today's audit-ran marker (or any of today's rows). */
export function hasAuditToday(ledgerRows, now = new Date()) {
  const day = now.toISOString().slice(0, 10);
  return ledgerRows.some((r) => r.auditDay === day);
}

/**
 * BRO-7840: GitHub fires the 04:10 audit cron hours late (BRO-4800), so the 11:30 digest can run before today's row
 * exists. When today's marker is missing, the digest runs the audit itself (dry-run: in-memory rows, nothing written,
 * so the late cron's real row does not collide) and prints the line from those rows. runAudit(day) -> rows[] | null.
 * Falls back to the stale-ledger line when the catch-up fails. Returns { line, caughtUp }.
 */
export function digestLineWithCatchUp(ledgerRows, { now = new Date(), runAudit = null } = {}) {
  if (!hasAuditToday(ledgerRows, now) && runAudit) {
    const day = now.toISOString().slice(0, 10);
    let fresh = null;
    try { fresh = runAudit(day); } catch { fresh = null; }
    if (Array.isArray(fresh)) {
      return { line: digestLine([...ledgerRows, ...fresh, runMarker(day)], { now }), caughtUp: true };
    }
  }
  return { line: digestLine(ledgerRows, { now }), caughtUp: false };
}

// BRO-10075: reviewed suites whose names differ from the source, or need a TS loader.
// Keep explicit: discovering any test that mentions a path would run unreviewed code.
const GROUPED_PROOF_TESTS = new Map([
  ['scripts/lib/show-updates-email.js', ['tests/unit/show-updates.test.mjs', 'node']],
  ['scripts/file-add-show-plan-card.js', ['tests/unit/add-requested-show-workflow-exit3.test.mjs', 'node']],
  ['scripts/money-monthly/lib.js', ['tests/unit/money-monthly.test.mjs', 'node']],
  ['src/lib/closing-label.ts', ['tests/unit/closing-label.test.mjs', 'npx tsx']],
]);

/**
 * PURE. The command the audit may run itself to prove a not-run script, or null. A bare `node <file>` is never
 * accepted by the vetted read-only safe-form gate (autonomous-triage-core.js explainUnsafeCheckCommand, kind:shape), so
 * the proof is the file's own unit test: colocated `<name>.test.{mjs,js}`, then `scripts/tests/<name>.test.*`, then
 * `tests/unit/<name>.test.mjs`, run as `node --test <test>`. Only a test that exists and that the gate accepts is
 * returned, followed by the reviewed grouped suites above (with their required runner). A script with no test gets
 * null (the card says so). BRO-7796: the old `node <file>` mapping was dead.
 * exists(path) -> boolean (repo-relative); defaults to "nothing exists" so a missing oracle never invents a command.
 */
export function safeRunCommand(file, explain, exists = () => false) {
  const m = /^(scripts\/(?:[\w.-]+\/)*)([\w.-]+?)\.(?:m?js|cjs)$/.exec(file);
  const grouped = GROUPED_PROOF_TESTS.get(file);
  if ((!m && !grouped) || /\.test\.[mc]?js$/.test(file)) return null;
  const candidates = [];
  if (m) {
    const [, dir, base] = m;
    for (const ext of ['mjs', 'js']) candidates.push([`${dir}${base}.test.${ext}`, 'node']);
    for (const ext of ['mjs', 'js']) candidates.push([`scripts/tests/${base}.test.${ext}`, 'node']);
    candidates.push([`tests/unit/${base}.test.mjs`, 'node']);
  }
  if (grouped) candidates.push(grouped);
  for (const [t, runner] of candidates) {
    let present = false;
    try { present = !!exists(t); } catch { present = false; }
    if (!present) continue;
    const cmd = `${runner} --test ${t}`;
    try { if (explain(cmd)?.ok) return cmd; } catch { /* gate error: never run anything */ }
  }
  return null;
}

// Workflows the audit may dispatch to prove a change: no spend, no email, no data writes (CLAUDE.md sections 8, 17).
// Each entry was read by hand (BRO-7796, second-opinion reviewed): contents: read only, no push step, no secret that
// spends or emails (notify-failure at severity warning posts nothing but a step summary), last 6 runs green.
//   check-cutoff-freshness.yml    node scripts/check-cutoff-freshness.js: tsc into a tmp dir, reads files
//   check-linear-drain-health.yml linear-drain-parked.js --dry-run (no ledger, no dispatch) + a read-only Linear query
// When unsure, leave a workflow out. The dispatch job in landed-change-proof.yml repeats this list (it must not trust
// the audit's output alone); tests/unit/landed-change-proof-allowlist.test.mjs fails when the two drift apart or an
// entry stops being read-only.
export const DISPATCH_ALLOWLIST = new Set(['check-cutoff-freshness.yml']);
export const DISPATCH_CAP = 3;

/**
 * PURE. Which allowlisted workflows to dispatch tonight to prove not-run files. rows: this night's audit rows;
 * existing: ledger rows. One dispatch per workflow per night (any green non-cron run of it proves every file it runs),
 * never for a sha that an earlier ledger row already requested, at most `cap`.
 * -> [{ workflow, shas: [sha], files: [{ sha, file }] }]
 */
export function dispatchPlan(rows, existing = [], { cap = DISPATCH_CAP, allow = DISPATCH_ALLOWLIST } = {}) {
  const asked = new Set(existing.filter((r) => (r.files || []).some((f) => f.dispatch?.requested)).map((r) => r.sha));
  const plan = new Map();
  for (const r of rows) {
    if (r.verdict !== 'not_run' || asked.has(r.sha)) continue;
    for (const f of (r.files || []).filter((x) => x.verdict === 'not_run')) {
      const wf = (f.workflows || []).find((w) => allow.has(w));
      if (!wf) continue;
      if (!plan.has(wf) && plan.size >= cap) continue;
      const e = plan.get(wf) || { workflow: wf, shas: [], files: [] };
      if (!e.shas.includes(r.sha)) e.shas.push(r.sha);
      e.files.push({ sha: r.sha, file: f.file });
      plan.set(wf, e);
    }
  }
  return [...plan.values()];
}

/** PURE. Rows that still need someone: failed / not_run code, after the audit's own safe runs. */
export function needsFollowUp(rows, existing = []) {
  // Only commits that have had a full day: a daily cron script that landed last evening has not had its run yet
  // (plan review: timing false misses). A commit is carded once: any earlier ledger row with a card skips it, and a
  // missed audit night is caught up by the next one (landedDay <= auditDay - 2, inside the window).
  const carded = new Set(existing.filter((r) => r.card).map((r) => r.sha));
  const selfProven = (r) => {
    // A file the audit ran itself and passed, or whose proving workflow it dispatched tonight, is not a miss yet:
    // the next night reads the run (a dispatch that never lands shows up again as not_run and is carded then).
    const open = (r.files || []).filter((f) => f.verdict === 'not_run');
    return r.verdict === 'not_run' && open.length > 0 && open.every((f) => (f.safeRun && f.safeRun.ok) || f.dispatch?.requested
      // BRO-9138: its land says a run would spend money or send email, so a card can only ask for the impossible. The
      // verdict stays not_run (ledger, digest); a unit test that ran and failed is still carded.
      || (f.landRecord === 'bypass' && f.safeRun?.ok !== false));
  };
  return rows.filter((r) => r.landedDay && r.landedDay <= dayMinus(r.auditDay, 2) && !carded.has(r.sha)
    && (r.verdict === 'failed' || r.verdict === 'not_run') && !selfProven(r));
}

/** PURE. Body of the one batched card per day. Cloud-session misses name the session check that should have caught them. */
export function cardBody(rows, { auditDay }) {
  const fmt = (r) => `- ${r.sha.slice(0, 10)} [${r.source}] ${r.verdict}: ${r.subject} (${r.files.filter((f) => f.verdict === r.verdict).map((f) => f.file).slice(0, 4).join(', ')})`;
  const cloud = rows.filter((r) => r.source === 'cloud');
  return [
    `Landed-change proof audit ${auditDay} (BRO-7790): ${rows.length} code change(s) on main with no independent run evidence, or a failed run.`,
    '',
    '## Changes',
    ...rows.slice(0, 60).map(fmt),
    '',
    '## Why each was not run by the audit',
    ...((m) => (m.length ? m : ['- n/a (failed runs, not unrun files)']))([...new Set(rows.flatMap((r) => r.files.filter((f) => f.noRunReason).map((f) => `- ${f.file}: ${f.noRunReason}`)))].slice(0, 30)),
    '',
    '## Cloud-session misses (the session Stop check scripts/lib/live-run-stop.mjs should have asked for a run)',
    ...(cloud.length ? cloud.slice(0, 30).map((r) => `- ${r.sha.slice(0, 10)} ${r.session || ''}: ${r.files.map((f) => f.file).slice(0, 3).join(', ')}`) : ['- none']),
    '',
    '## What to do',
    'For each change: run it for real now (a --dry-run counts, --help does not), or dispatch the workflow that runs it and read the run. If it failed, fix it.',
    '',
    '## Acceptance criteria',
    'The latest tracked audit row for every named commit is proven, deployed or waiting. After running the change, refresh the audit ledger so the read-only check can see the evidence.',
    `VERIFY: node scripts/check-landed-change-proof.js --sha=${rows.map((r) => r.sha).join(',')}`,
  ].join('\n');
}

/** PURE. `session_01...` from a Claude-Session trailer value (a claude.ai URL or a bare id), or null. */
export const webSessionOf = (v) => (String(v || '').match(/session_[A-Za-z0-9]+/) || [])[0] || null;

/**
 * BRO-7910, advisory (CLAUDE.md section 19): web sessions that landed code on `landedDay` and have no session-retro row.
 * A retro row matches by its `webSessionId`, or (rows written before that field existed) by a commit sha in `links`.
 * rows: this audit's rows (cloud source, `session` trailer); retroRows: data/audit/session-retro.jsonl.
 * -> { landed: n distinct web sessions, covered: n, missing: [{ session, shas: [] }] }
 */
export function retroCoverageGaps(rows, retroRows, landedDay, ledgerSessions = []) {
  // BRO-7911: rows written before webSessionId existed carry no session id and no sha in links, so 15 of 24 sessions on
  // 2026-11-20 read as uncovered. A session whose own commit touched the retro ledger (ledgerSessions: Claude-Session trailers of commits that touched the ledger, from git; the audit's rows drop data-only commits, so a retro commit's sha never appears in them) is covered.
  const have = new Set([...retroRows.map((r) => r.webSessionId).filter(Boolean), ...ledgerSessions.map(webSessionOf).filter(Boolean)]);
  const linked = [];
  for (const r of retroRows) for (const l of r.links || []) if (/^[0-9a-f]{7,40}$/.test(l)) linked.push(l);
  const by = new Map();
  for (const r of rows) {
    if (r.landedDay !== landedDay || r.marker) continue;
    const id = webSessionOf(r.session);
    if (!id) continue;
    (by.get(id) || by.set(id, []).get(id)).push(r.sha);
  }
  const missing = [];
  for (const [session, shas] of by) {
    if (have.has(session) || shas.some((sha) => linked.some((l) => l && sha.startsWith(l)))) continue;
    missing.push({ session, shas: shas.map((x) => x.slice(0, 10)) });
  }
  return { landed: by.size, covered: by.size - missing.length, missing };
}

/**
 * BRO-7910: why a not-run file got no run tonight (neither a safe test run nor a dispatch). Recorded on the ledger row so
 * "nobody ran it" is never silent: a commit that cannot be run says why, and the card lists the reason.
 * f: a not_run file entry (kind, workflows, safeRun, dispatch). -> string | null (null when a run or dispatch exists).
 */
export function noRunReason(f) {
  if (f.verdict !== 'not_run' || f.dispatch || f.safeRun?.ok || f.safeRun?.wouldRun) return null;
  if (f.safeRun) return `its unit test (${f.safeRun.cmd || 'colocated test'}) ran and failed (exit ${f.safeRun.exit}): fix it`;
  if (f.landRecord === 'bypass') return 'its land recorded NO-LIVE-RUN (a run would spend money or send email): no card, still counted as not run';
  if (f.kind === 'src') return 'site code not live in the READY Vercel production deploy yet: the next deploy proves it';
  if (f.kind === 'workflow') return 'workflow file: only its own next run proves it (dispatch it or wait for its cron)';
  const wfs = f.workflows || [];
  if (wfs.some((w) => DISPATCH_ALLOWLIST.has(w))) return 'its workflow is on the dispatch allowlist but was not dispatched tonight (cap, an earlier request, or --no-dispatch): the next night retries';
  if (wfs.length) return `no usable unit test, and its workflow (${wfs.slice(0, 2).join(', ')}) is not on the no-spend dispatch allowlist (spends, emails or writes data); add a unit test or wait for its scheduled run`;
  return 'no usable unit test, and no workflow runs it';
}
