#!/usr/bin/env node
/**
 * guidance-refs.js (BRO-9626): the instruction files every session reads must point at things
 * that exist. The Dec 2026 prompt audit found six project skills saved as `skill.md`: Claude Code
 * looks for `SKILL.md`, so on Linux (every cloud session) /visual-qa, /go-live-now and four others
 * silently did not exist, plus commands, files and a Next.js version that were long gone.
 *
 * Checks: skill file names, repo paths, slash commands and the Next.js major version.
 * CLI: node scripts/lib/guidance-refs.js   (exit 1 on findings)
 */
const fs = require('fs');
const path = require('path');
const { listShowDirs } = require('./list-show-dirs');

const ROOT_FILES = ['CLAUDE.md', '.claude/CLOUD.md', 'AGENTS.md', '.github/workflows/CLAUDE.md'];
const PATH_RE = /(?<![\w/~.-])((?:scripts|docs|tests|src|supabase|\.claude|\.github)\/[\w./-]+\.(?:md|js|mjs|ts|tsx|sh|yml|json|py))\b/g;

// Built into Claude Code, or a site route / temp path that only looks like a command.
const NOT_OURS = new Set(['code-review', 'doctor', 'effort', 'compact', 'tmp', 'dispatches', 'ingest', 'send']);
// Examples, another repo's file, or a per-machine file that is never committed.
const PATH_OK = new Set(['src/app/manifest.ts', 'src/models/index.ts', 'src/models/user.ts', 'docs/CARETAKER.md', '.claude/settings.local.json']);
// Third-party skills are updated upstream, so only their file name is checked.
const THIRD_PARTY = new Set(['last30days']);

function findSkillNameProblems(dirs) {
  return dirs.filter((d) => !d.files.includes('SKILL.md'))
    .map((d) => `.claude/skills/${d.name}: no SKILL.md (exact capitals), so Claude Code on Linux does not load the skill`);
}

function findTextProblems({ file, text, exists, commands, nextMajor, routes = new Set() }) {
  const out = [];
  for (const p of new Set([...text.matchAll(PATH_RE)].map((m) => m[1]))) {
    if (!PATH_OK.has(p) && !exists(p)) out.push(`${file}: points at ${p}, which does not exist`);
  }
  // In backticks any name counts; in plain prose only hyphenated ones, where prose like and/or is common.
  const named = [...text.matchAll(/`\/([a-z][a-z0-9-]+)[` ]/g), ...text.matchAll(/(?<=^|[\s(])\/([a-z0-9]+(?:-[a-z0-9]+)+)(?=[\s,;:)]|\.(?:\s|$)|$)/gm)];
  for (const c of new Set(named.map((m) => m[1]))) {
    if (!NOT_OURS.has(c) && !routes.has(c) && !commands.has(c)) out.push(`${file}: names /${c}, which is not a command or skill here`);
  }
  for (const v of new Set([...text.matchAll(/Next\.js (\d+)/g)].map((m) => m[1]))) {
    if (Number(v) !== nextMajor) out.push(`${file}: says Next.js ${v}, package.json has ${nextMajor}`);
  }
  return out;
}

function auditGuidance(root) {
  const ls = (d) => (fs.existsSync(path.join(root, d)) ? fs.readdirSync(path.join(root, d)) : []);
  const skills = listShowDirs(path.join(root, '.claude/skills'), { silent: true })
    .map((name) => ({ name, files: ls(`.claude/skills/${name}`) }));
  const mdIn = (d) => ls(d).filter((f) => f.endsWith('.md')).map((f) => `${d}/${f}`);
  const commandFiles = mdIn('.claude/commands');
  const commands = new Set([...commandFiles.map((f) => path.basename(f, '.md')), ...skills.map((s) => s.name)]);
  const files = [...ROOT_FILES, ...commandFiles, ...mdIn('.claude/agents'),
    ...skills.filter((s) => !THIRD_PARTY.has(s.name)).flatMap((s) => s.files.filter((f) => f.toLowerCase() === 'skill.md').map((f) => `.claude/skills/${s.name}/${f}`))];
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const nextMajor = Number(String(pkg.dependencies.next).match(/\d+/)[0]);
  // A site page such as /west-end is not a command; read from src/app so a new page never needs a list edit here.
  const routes = new Set(ls('src/app'));
  const exists = (p) => fs.existsSync(path.join(root, p));
  return [...findSkillNameProblems(skills), ...files.filter(exists).flatMap((file) =>
    findTextProblems({ file, text: fs.readFileSync(path.join(root, file), 'utf8'), exists, commands, nextMajor, routes }))];
}

module.exports = { auditGuidance, findSkillNameProblems, findTextProblems };

if (require.main === module) {
  const problems = auditGuidance(path.resolve(__dirname, '../..'));
  console.log(problems.length ? problems.join('\n') : 'guidance refs: clean');
  process.exit(problems.length ? 1 : 0);
}
