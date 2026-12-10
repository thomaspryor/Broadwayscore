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
// Pure functions only; the CLI (scripts/land-run-proof-check.js) does the git I/O and always exits 0.
import { classifyPath, safeRunCommand } from './landed-change-proof.mjs';
import { CMD_WRAPPER_PREFIX } from './review-coverage.mjs';

// Mirrors live-run-stop.mjs (CMD_START, NOT_A_RUN_RE, NO_LIVE_RUN_RE and the bypass reason rules), which does not export them.
const CMD_START = `(?:^|[;&|(\\n])\\s*(?:${CMD_WRAPPER_PREFIX}\\s+)*`;
const NOT_A_RUN_RE = /(?:^|\s)(?:--help|-h|--version|--check|-c)(?:\s|$)/;
const EXECUTED_RE = /^[ \t>*_-]*(?:\*\*|__)?EXECUTED(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(\S.*)$/gim;
const NO_LIVE_RUN_RE = /^[ \t>*_-]*(?:\*\*|__)?NO-LIVE-RUN(?:\*\*|__)?[ \t]*:(?:\*\*|__)?[ \t]*(\S.{14,})$/gim;
const REAL_COST_REASON_RE = /\b(?:e-?mail|broadcast|subscribers?|readers?|resend|send(?:s|ing)?|\$\d|money|paid|spend\w*|cost\w*|charge\w*|credits?|quota)\b/i;
const SCHEDULE_ONLY_REASON_RE = /\b(?:cron|schedul\w*|tomorrow|tonight|overnight|next run|nightly|daily run|only runs|runs (?:at|every|on))\b/i;

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** PURE. A bypass reason that is only "it runs on a schedule" is refused unless it names a money/email cost. */
export const bypassAccepted = (why) => !SCHEDULE_ONLY_REASON_RE.test(why) || REAL_COST_REASON_RE.test(why);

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

/** PURE. Does this command run `file` for real (directly, or through its own unit test)? */
export function commandRunsFile(cmd, file) {
  const c = String(cmd || '');
  const direct = new RegExp(`${CMD_START}(?:node|npx\\s+tsx|npx\\s+ts-node|tsx|ts-node|bash|sh|python3?)\\s+(?:-\\S+\\s+)*(?:\\S*/)?${esc(file)}(?=\\s|$|[;&|)])([^\\n;&|]*)`);
  const m = direct.exec(c);
  if (m && !NOT_A_RUN_RE.test(m[1]) && !/\s(?:--check|-c)\s/.test(m[0])) return true;
  // The audit's own proof for a script: its colocated / scripts/tests / tests/unit unit test under node --test.
  const testCmd = safeRunCommand(file, () => ({ ok: true }), (t) => c.includes(t));
  if (testCmd) {
    const t = testCmd.replace(/^node --test /, '');
    if (new RegExp(`${CMD_START}node\\s+(?:-\\S+\\s+)*--test\\b[^\\n;&|]*?(?:\\S*/)?${esc(t)}(?=\\s|$|[;&|)])`).test(c)) return true;
  }
  return false;
}

/**
 * PURE. Judge a land's commits. commits: oldest first, [{ sha, body, files: [{ path, status }] }] (status from
 * git --name-status: 'A' | 'M' | 'D' | ...). index: workflowScriptIndex() of the branch tree.
 * -> { status: 'none' | 'ok' | 'missing', judged: n, files: [{ file, workflows, verdict: 'run'|'bypass'|'missing', sha }] }
 */
export function judgeRunProof({ commits = [], index = new Map() } = {}) {
  const last = new Map(); // file -> { at, sha, workflows, deleted }
  commits.forEach((c, at) => {
    for (const f of c.files || []) {
      const cls = classifyPath(f.path, { index });
      if (cls.kind !== 'script') continue;
      last.set(f.path, { at, sha: c.sha, workflows: cls.workflows, deleted: /^D/.test(f.status || '') });
    }
  });
  const live = [...last].filter(([, v]) => !v.deleted);
  const ev = commits.map((c) => evidenceIn(c.body));
  const files = live.map(([file, v]) => {
    const after = ev.slice(v.at);
    if (after.some((e) => e.commands.some((cmd) => commandRunsFile(cmd, file)))) return { file, workflows: v.workflows, verdict: 'run', sha: v.sha };
    const bare = live.length === 1 && after.some((e) => e.bypass.some((b) => b.file === null));
    if (bare || after.some((e) => e.bypass.some((b) => b.file === file))) return { file, workflows: v.workflows, verdict: 'bypass', sha: v.sha };
    return { file, workflows: v.workflows, verdict: 'missing', sha: v.sha };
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
