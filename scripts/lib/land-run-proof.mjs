// BRO-9138: land-time run proof (ADVISORY, CLAUDE.md rule 19). The daily landed-change proof audit
// (scripts/landed-change-proof-audit.js, BRO-7790) found 44 of 818 landed commits where an edited script that a workflow
// runs was never run (cards BRO-7796, BRO-8835, BRO-9099). The audit finds them days later; the session Stop check
// (live-run-stop.mjs) only sees cloud transcripts. This check runs in land.yml's Checks job and in land-local-check.js,
// on the branch's own commits, and warns when an edited runnable script carries no run record.
//
// "Runnable script" is the audit's own class: classifyPath() kind 'script', i.e. a path a workflow names directly
// (workflowScriptIndex; test.yml and land.yml do not count, the land run executes those). Tests, docs, data, libs and
// hooks are not judged here.
//
// A run record is a line in a branch commit message, in the commit that last edited the file or a later one:
//   EXECUTED: node scripts/x.js --dry-run — <what it proved>   (the Gate 5 convention; --help/--version/--check do not count)
//   EXECUTED: node --test scripts/x.test.mjs — ...           (the file's own unit test, the audit's safe-run proof)
//   NO-LIVE-RUN: scripts/x.js: <15+ chars on why>              (spends money / sends email; the live-run-stop bypass,
//                                                              "it runs on cron" alone is refused there and here)
// A bare NO-LIVE-RUN: <reason> covers the branch only when it edits a single runnable script (as in live-run-stop).
//
// Two more readers (BRO-9138, 2026-12-29: the class came back because land.yml prints its warning after the session has
// pushed, 87% of judged lands carried no record, and the audit carded even an accepted NO-LIVE-RUN):
//   sessionWarning()  shown to the session itself by the land-push preflight (land-preflight.mjs, advisory), and it also
//                     covers workflow files and untested libs, which land.yml's verdict does not judge.
//   landBypasses()    lets the daily audit skip the follow-up card for a file whose land says running it would spend
//                     money or send email. EXECUTED: lines are never honoured there: the audit stays independent.
//
// Pure functions only; the CLI (scripts/land-run-proof-check.js) does the git I/O and always exits 0.
import { classifyPath, safeRunCommand } from './landed-change-proof.mjs';
import { CMD_WRAPPER_PREFIX } from './review-coverage.mjs';

import { NO_LIVE_RUN_RE as NO_LIVE_RUN_LINE_RE, INTERPRETER_FLAGS, REAL_COST_REASON_RE, bypassAccepted } from './live-run-stop.mjs';

// CMD_START and NOT_A_RUN_RE stay local on purpose: NOT_A_RUN_RE here also refuses --check/-c (a syntax check is not a
// run), which live-run-stop's does not. The NO-LIVE-RUN line and the bypass reason rules come from live-run-stop.mjs
// (BRO-9157) so the two checks accept the same bypasses.
const CMD_START = `(?:^|[;&|(\\n])\\s*(?:${CMD_WRAPPER_PREFIX}\\s+)*`;
const NOT_A_RUN_RE = /(?:^|\s)(?:--help|-h|--version|--check|-c)(?:\s|$)/;
const EXECUTED_RE = /^[ \t>*_-]*(?:\*\*|__)?EXECUTED(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(\S.*)$/gim;
const NO_LIVE_RUN_RE = new RegExp(NO_LIVE_RUN_LINE_RE.source, 'gim');

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** PURE. A bypass reason that is only "it runs on a schedule" is refused unless it names a money/email cost (live-run-stop.mjs). */
export { bypassAccepted };

/** PURE. The reason itself (paths dropped: scripts/send-x.js is a name, not a cost) says a run would spend money or send email. */
export const namesRealCost = (reason) => REAL_COST_REASON_RE.test(String(reason || '').replace(/\S*\/\S*|\S+\.(?:m?js|cjs|ts|sh|py|ya?ml)\b/g, ' '));

/** PURE. The command part of an EXECUTED: line (before " — " / " -- " / " – "), backticks dropped. */
export function executedCommand(text) {
  return String(text || '').split(/\s(?:—|–|--)\s/)[0].replace(/`/g, '').trim();
}

/**
 * PURE. Run-record lines in one commit message.
 * -> { commands: [string], bypass: [{ file: string|null, reason }] }
 */
export function evidenceIn(body) {
  const text = String(body || '');
  const commands = [...text.matchAll(EXECUTED_RE)].map((m) => executedCommand(m[1])).filter(Boolean);
  const bypass = [];
  for (const m of text.matchAll(NO_LIVE_RUN_RE)) {
    // A line that names a script is scoped to it; a reason under 15 chars is refused, never downgraded to a bare bypass.
    const scoped = m[1].match(/^`?((?:scripts|\.github)\/[\w./-]+)`?\s*[:—–-]\s*(.*)$/);
    if (scoped) { if (scoped[2].trim().length >= 15 && bypassAccepted(scoped[2])) bypass.push({ file: scoped[1], reason: scoped[2].trim() }); }
    else if (bypassAccepted(m[1])) bypass.push({ file: null, reason: m[1].trim() });
  }
  return { commands, bypass };
}

/** PURE. Does this command run `file` itself (not its unit test)? */
export function commandRunsDirect(cmd, file) {
  const c = String(cmd || '');
  const direct = new RegExp(`${CMD_START}(?:node|npx\\s+tsx|npx\\s+ts-node|tsx|ts-node|bash|sh|python3?)\\s+${INTERPRETER_FLAGS}(?:\\S*/)?${esc(file)}(?=\\s|$|[;&|)])([^\\n;&|]*)`);
  const m = direct.exec(c);
  return !!m && !NOT_A_RUN_RE.test(m[1]) && !/\s(?:--check|-c)\s/.test(m[0]);
}

/** PURE. Does this command run `file` for real (directly, or through its own unit test)? */
export function commandRunsFile(cmd, file) {
  const c = String(cmd || '');
  if (commandRunsDirect(c, file)) return true;
  // Share the audit's reviewed suite and runner, including grouped suites that need tsx.
  const testCmd = safeRunCommand(file, () => ({ ok: true }), (t) => c.includes(t));
  if (testCmd && !NOT_A_RUN_RE.test(c)) {
    const [runner, t] = testCmd.split(' --test ');
    const interpreter = runner.split(' ').map(esc).join('\\s+');
    if (new RegExp(`${CMD_START}${interpreter}\\s+(?:-\\S+\\s+)*--test\\b[^\\n;&|]*?(?:\\S*/)?${esc(t)}(?=\\s|$|[;&|)])`).test(c)) return true;
  }
  return false;
}

/**
 * PURE. Judge a land's commits. commits: oldest first, [{ sha, body, files: [{ path, status }] }] (status from
 * git --name-status: 'A' | 'M' | 'D' | ...). index: workflowScriptIndex() of the branch tree.
 * Optional, off by default so land.yml's recorded verdict keeps its meaning: libIndex (lib -> workflows) also judges libs,
 * libScripts (lib -> workflow scripts that load it) lets a run of such a script count for the lib, and workflows: true
 * judges workflow files, which only a file-scoped NO-LIVE-RUN can cover (nothing can run them before they land).
 * -> { status: 'none' | 'ok' | 'missing', judged: n, files: [{ file, workflows, verdict: 'run'|'bypass'|'missing', sha }] }
 */
export function judgeRunProof({ commits = [], index = new Map(), libIndex = new Map(), libScripts = new Map(), workflows = false } = {}) {
  const judgedKind = (k) => k === 'script' || (k === 'lib' && libIndex.size > 0) || (k === 'workflow' && workflows);
  const last = new Map(); // file -> { at, sha, workflows, deleted }
  commits.forEach((c, at) => {
    for (const f of c.files || []) {
      const cls = classifyPath(f.path, { index, libIndex });
      if (!judgedKind(cls.kind)) continue;
      last.set(f.path, { at, sha: c.sha, kind: cls.kind, workflows: cls.workflows, deleted: /^D/.test(f.status || '') });
    }
  });
  const live = [...last].filter(([, v]) => !v.deleted);
  const ev = commits.map((c) => evidenceIn(c.body));
  const files = live.map(([file, v]) => {
    const after = ev.slice(v.at);
    const ran = (cmd) => commandRunsFile(cmd, file) || (libScripts.get(file) || []).some((s) => commandRunsDirect(cmd, s));
    const covers = after.flatMap((e) => e.bypass).filter((b) => b.file === file || (b.file === null && live.length === 1 && v.kind === 'script'));
    const bypassed = covers.length > 0;
    const costBypass = covers.some((b) => namesRealCost(b.reason)); // kept apart from verdict: a run record must not hide it
    const run = v.kind !== 'workflow' && after.some((e) => e.commands.some(ran));
    return { file, kind: v.kind, workflows: v.workflows, verdict: run ? 'run' : bypassed ? 'bypass' : 'missing', costBypass, sha: v.sha };
  });
  const status = !files.length ? 'none' : files.some((f) => f.verdict === 'missing') ? 'missing' : 'ok';
  return { status, judged: files.length, files };
}

/** PURE. Report lines; ::warning:: annotations for missing files (GitHub renders them on the run page). */
export function formatRunProof(result) {
  const out = [`land-run-proof: ${result.status} (${result.judged} runnable script(s) edited, ${result.files.filter((f) => f.verdict === 'missing').length} without a run record)`];
  for (const f of result.files) {
    if (f.verdict !== 'missing') { out.push(`  ${f.verdict}: ${f.file}`); continue; }
    out.push(`::warning title=BRO-9138 no run record (advisory)::${f.file} (run by ${f.workflows.slice(0, 3).join(', ')}) was edited on this branch (last in ${String(f.sha).slice(0, 10)}) and no branch commit from that one on says it was run. Run it for real (a --dry-run counts, --help does not) and add "EXECUTED: node ${f.file} ... — <what it showed>" to the commit message, or "NO-LIVE-RUN: ${f.file}: <why running it would spend money or send email>".`);
  }
  return out;
}

const SELF_PROVING_WORKFLOWS = new Set(['.github/workflows/land.yml', '.github/workflows/test.yml']); // the land itself runs these

/**
 * PURE. The land-push preflight's text for the session, or null. result: judgeRunProof() with every option on.
 * hasOwnTest(file): the audit can run the file's own unit test, so an unrecorded lib is not a miss.
 * commentOnly(file): the whole branch only changes comments in that workflow file. libScripts: as in judgeRunProof.
 */
export function sessionWarning(result, { hasOwnTest = () => false, commentOnly = () => false, libScripts = new Map(), max = 5 } = {}) {
  const open = result.files.filter((f) => f.verdict === 'missing'
    && !(f.kind === 'lib' && hasOwnTest(f.file))
    && !(f.kind === 'workflow' && (SELF_PROVING_WORKFLOWS.has(f.file) || commentOnly(f.file))));
  if (!open.length) return null;
  const how = (f) => {
    if (f.kind === 'workflow') return `after it lands, dispatch it (node scripts/cloud-dispatch.js ${f.workflows[0]} --wait) and read the run`;
    if (f.kind === 'lib') { const s = (libScripts.get(f.file) || [])[0]; return s ? `run a script that loads it, e.g. ${s}` : 'run a script that loads it'; }
    return `run it now (a --dry-run counts, --help does not); ${f.workflows.slice(0, 2).join(', ')} runs it`;
  };
  return [
    `run proof (BRO-9138, advisory): this land changes ${open.length} file(s) a workflow runs, and no commit message says they were run. The daily audit files a card for each one nothing has run two days from now.`,
    ...open.slice(0, max).map((f) => `- ${f.file}: ${how(f)}`),
    ...(open.length > max ? [`- and ${open.length - max} more`] : []),
    'Fix what the run shows and land again. Record it in a commit message on the branch: "EXECUTED: <command> — <what it showed>". If running it would spend money or send email: "NO-LIVE-RUN: <file>: <why>".',
  ].join('\n');
}

/**
 * PURE. For the daily audit: sha -> Set(files) whose land recorded a NO-LIVE-RUN that names a money or email
 * cost. Any other excuse ("no time today") still gets its card. commits: oldest first,
 * [{ sha, body, files: [path] }]. Commits sharing a Claude-Session trailer are one land; a commit without one stands alone.
 */
export function landBypasses(commits, { index, libIndex } = {}) {
  const groups = new Map();
  for (const c of commits) {
    const key = (String(c.body || '').match(/^Claude-Session:\s*(\S+)/m) || [])[1] || c.sha;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push({ sha: c.sha, body: c.body, files: (c.files || []).map((path) => ({ path })) });
  }
  const out = new Map();
  for (const g of groups.values()) {
    const by = new Set(judgeRunProof({ commits: g, index, libIndex, workflows: true }).files.filter((f) => f.costBypass).map((f) => f.file));
    if (by.size) for (const c of g) out.set(c.sha, by);
  }
  return out;
}
