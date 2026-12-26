// BRO-9011, advisory (rule 19). A land that adds a NEW skill directory under
// .claude/skills/ or .agents/skills/ with executable code or vendored packages
// must carry a `SKILL-REVIEWED: <source URL + what was checked>` line in one of
// its commit messages, or the land preflight warns. Outside skills run on the
// owner's machine with the session's permissions; a reviewed record is the only
// thing between a copied skill and whatever its scripts do.
//
// Pure decision (judgeSkillAdds) is separated from the git reads
// (thirdPartySkillWarnings) so the test drives the real function with plain
// data. Fails open: any git error means no warning.
import { spawnSync } from 'node:child_process';

export const SKILL_ROOT_RE = /^(\.claude|\.agents)\/skills\/([^/]+)\//;
export const EXEC_FILE_RE = /\.(py|js|mjs|cjs|ts|mts|cts|sh|bash|zsh|rb|pl|php|ps1|bat|cmd)$/i;
export const VENDORED_RE = /(^|\/)node_modules\//;
// "SKILL-REVIEWED: <skill name> <source URL + what was checked>": the line must name the skill
// (its directory name), carry 20+ non-space characters, and not be the unfilled template.
export const REVIEW_LINE_RE = /^SKILL-REVIEWED:[ \t]*(\S.*)$/gm;
// Judged per ADDED FILE, never per directory: a markdown-only skill that later gains a script, or a
// reviewed skill that gains a new one, is flagged too. Files already on base are not "added".

function reviewedFor(dirName, messages) {
  for (const msg of messages) {
    for (const m of String(msg).replace(/\r/g, '').matchAll(REVIEW_LINE_RE)) {
      const text = m[1].trim();
      if (text.replace(/\s/g, '').length < 20 || /<[^>]*>/.test(text)) continue;
      const first = text.split(/\s+/)[0].replace(/[:,;]+$/, '');
      if (first.toLowerCase() === dirName.toLowerCase()) return true;
    }
  }
  return false;
}

/**
 * @param {{added: string[], messages: string[]}} input
 *   added: paths ADDED by the branch (no rename detection); messages: commit messages on the branch.
 * -> { flagged: Array<{dir, files}>, warnings: string[] }
 */
export function judgeSkillAdds({ added, messages = [], execMode = [] }) {
  const modeSet = new Set(execMode);
  const byDir = new Map();
  for (const f of added) {
    const m = SKILL_ROOT_RE.exec(f);
    if (!m) continue;
    if (!EXEC_FILE_RE.test(f) && !VENDORED_RE.test(f) && !modeSet.has(f)) continue;
    const dir = `${m[1]}/skills/${m[2]}`;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }
  const flagged = [...byDir.entries()].filter(([dir]) => !reviewedFor(dir.split('/').pop(), messages)).map(([dir, files]) => ({ dir, files }));
  if (!flagged.length) return { flagged, warnings: [] };
  const shown = flagged.slice(0, 3).map((d) => `${d.dir} (${d.files.length} executable/vendored file(s), e.g. ${d.files[0]})`).join('; ');
  return {
    flagged,
    warnings: [
      `New executable code in an outside skill without a recorded review: ${shown}. A skill with scripts or vendored packages runs with this session's permissions (a public set of skills was found carrying malware). Read the scripts, then add one line to a commit message naming the skill: SKILL-REVIEWED: <skill name> <source URL + what you checked>. Markdown-only additions are not flagged.`,
    ],
  };
}

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** -> { flagged, warnings } for the branch `src` against `base`. */
export function thirdPartySkillWarnings({ base, src, cwd }) {
  const none = { flagged: [], warnings: [] };
  try {
    const d = git(cwd, ['-c', 'core.quotePath=false', 'diff', '--raw', '-z', '--no-renames', '--diff-filter=A', `${base}...${src}`, '--', '.claude/skills', '.agents/skills']);
    if (d.status !== 0) return none;
    const parts = d.stdout.split('\0').filter(Boolean);
    const added = [];
    const execMode = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const mode = parts[i].split(' ')[1];
      added.push(parts[i + 1]);
      if (mode === '100755') execMode.push(parts[i + 1]);
    }
    if (!added.some((f) => EXEC_FILE_RE.test(f) || VENDORED_RE.test(f) || execMode.includes(f))) return none;
    const log = git(cwd, ['log', '--no-merges', '--format=%B%x00', `${base}..${src}`]);
    if (log.status !== 0) return none;
    const messages = log.stdout.split('\0').map((x) => x.trim()).filter(Boolean);
    return judgeSkillAdds({ added, messages, execMode });
  } catch {
    return none;
  }
}
