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
export const EXEC_FILE_RE = /\.(py|js|mjs|cjs|sh)$/i;
export const VENDORED_RE = /(^|\/)node_modules\//;
export const REVIEW_LINE_RE = /^SKILL-REVIEWED:[ \t]*(\S.{19,})$/m;
// Skills already on main when the check landed (reviewed by the owner 2026-12-08).
export const GRANDFATHERED = new Set(['.claude/skills/last30days']);

/**
 * @param {{added: string[], existingDirs: Set<string>, messages: string[]}} input
 *   added: paths ADDED by the branch; existingDirs: skill dirs ("<root>/skills/<name>")
 *   that already exist on the base; messages: full commit messages on the branch.
 * -> { flagged: Array<{dir, files}>, reviewed: boolean, warnings: string[] }
 */
export function judgeSkillAdds({ added, existingDirs = new Set(), messages = [], grandfathered = GRANDFATHERED }) {
  const byDir = new Map();
  for (const f of added) {
    const m = SKILL_ROOT_RE.exec(f);
    if (!m) continue;
    const dir = `${m[1]}/skills/${m[2]}`;
    if (existingDirs.has(dir) || grandfathered.has(dir)) continue;
    if (!EXEC_FILE_RE.test(f) && !VENDORED_RE.test(f)) continue;
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir).push(f);
  }
  const flagged = [...byDir.entries()].map(([dir, files]) => ({ dir, files }));
  const reviewed = messages.some((msg) => REVIEW_LINE_RE.test(String(msg)));
  if (!flagged.length || reviewed) return { flagged, reviewed, warnings: [] };
  const shown = flagged.slice(0, 3).map((d) => `${d.dir} (${d.files.length} executable/vendored file(s), e.g. ${d.files[0]})`).join('; ');
  return {
    flagged,
    reviewed,
    warnings: [
      `New outside skill directory without a recorded review: ${shown}. A skill with scripts or vendored packages runs with this session's permissions (a public set of skills was found carrying malware). Read its scripts, then add one line to a commit message: SKILL-REVIEWED: <source URL + what you checked, 20+ chars>. Markdown-only skills are not flagged.`,
    ],
  };
}

function git(cwd, args) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

/** -> { flagged, reviewed, warnings } for the branch `src` against `base`. */
export function thirdPartySkillWarnings({ base, src, cwd }) {
  const none = { flagged: [], reviewed: false, warnings: [] };
  try {
    const d = git(cwd, ['diff', '--name-only', '--diff-filter=A', `${base}...${src}`, '--', '.claude/skills', '.agents/skills']);
    if (d.status !== 0) return none;
    const added = d.stdout.split('\n').filter(Boolean);
    if (!added.some((f) => EXEC_FILE_RE.test(f) || VENDORED_RE.test(f))) return none;
    const existing = git(cwd, ['ls-tree', '-d', '--name-only', base, '.claude/skills/', '.agents/skills/']);
    const existingDirs = new Set(existing.status === 0 ? existing.stdout.split('\n').filter(Boolean) : []);
    const log = git(cwd, ['log', '--format=%B%x00', `${base}..${src}`]);
    if (log.status !== 0) return none;
    const messages = log.stdout.split('\0').map((s) => s.trim()).filter(Boolean);
    return judgeSkillAdds({ added, existingDirs, messages });
  } catch {
    return none;
  }
}
