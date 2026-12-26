#!/usr/bin/env node
// BRO-7645: close the session-retro loop (BRO-7629 item 6). The audit of its first 15h found 9 of 13
// code-landing sessions wrote a retro row, and almost none linked a fix or card to a flagged one.
// This Stop check asks a cloud session that LANDED code (edited src/, scripts/, .github/ or .claude/
// and pushed to land/<name>) and now claims SAFE TO ARCHIVE for two things:
//   1. a `session-retro.js --record` run, and
//   2. fix links on that record: `--fixes=BRO-N,<sha>` or `--no-action="<reason>"`.
// It reads the TRANSCRIPT (the record command and its flags), not the ledger file: a session in a
// worktree writes its row to the worktree's copy, which this hook's checkout cannot see. The ledger
// stays the data store; the transcript is the witness. It does not judge whether a fix is real
// (--fixes validates the shape; the weekly rollup counts what recurs). Up to MAX_NUDGES (3) per transcript per reason
// (exit 2, BRO-7729) plus a log line in .cache/retro-coverage-stop.log so the hit rate is readable.
// Cloud only, fails open on any error, kill switch RETRO_COVERAGE_STOP_DISABLE=1.
// Wired in .claude/hooks/verify-edits.sh as [VE:RETROCOV]; pinned by retro-coverage-stop.test.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { walkTranscript } from './transcript-scan.mjs';
import { landedPushIndices, claimsSafeToArchive, runShellCode } from './review-coverage.mjs';

// BRO-7911: a board-workers firing (2026-11-20 14:48Z) landed code and closed `ACTION NEEDED FROM YOU` (a parked card needed the
// owner), so a SAFE-TO-ARCHIVE-only check never looked at it. Any final verdict that ENDS the work counts: SAFE TO ARCHIVE/EXIT
// or ACTION NEEDED FROM YOU. KEEP OPEN is a session still waiting, not a close.
export function claimsClose(message) {
  if (claimsSafeToArchive(message)) return true;
  const text = String(message || '').replace(/```[\s\S]*?```/g, '');
  const lines = text.split('\n').map((l) => l.trim().replace(/^[*_>#\s•-]+/, '').replace(/[*_\s]+$/, '')).filter((l) => l && !/^[-=_*~\s\u2500-\u257f\u2022\u00b7]+$/.test(l));
  return lines.length > 0 && /^ACTION NEEDED FROM YOU\b/.test(lines[lines.length - 1]);
}
import { isMainModule } from './is-main-module.mjs';

const CODE_PATH_RE = /^(?:src|scripts|\.github|\.claude)\//;
/** A path relative to the repo or worktree root, or '' for files outside it (memory, ~/.claude). */
function repoRelative(p) {
  const s = String(p || '');
  if (/\/\.claude\/projects\//.test(s)) return '';
  const wt = s.match(/\.claude\/worktrees\/[^/]+\/(.*)$/);
  if (wt) return wt[1];
  return s.replace(/^\/(?:home\/user|repo|workspace)\/[^/]+\//, '').replace(/^\//, '');
}
const RECORD_RE = /session-retro\.js\b[^\n;&|]*--record\b/;
const LINK_RE = /--(?:fixes=(?:BRO-\d+|[0-9a-f]{7,40})|no-action=\S)/;

// BRO-7701: auto-mode sessions often edit with the shell (sed -i, a python/node heredoc, cat >, tee), which the
// Edit/Write check alone missed: the audit session landed a config change that way and this gate let it through.
// .claude/ state and ledger files (.claude/state/, *.jsonl, a bare worktree dir) are not code: only hooks, commands,
// skills, agents and top-level config JSON count.
const CODE_TOKEN = String.raw`(?:src/|scripts/|\.github/|\.claude/(?:hooks|commands|skills|agents)/|\.claude/[\w.-]+\.json\b)`;
const B = String.raw`(?:^|[\s'"=(<>])`; // a path starts at a boundary (after normalizing, absolute repo paths start bare)
const TARGET_RE = new RegExp(`${B}['"]?${CODE_TOKEN}`);
const SCRIPT_WRITE_RE = /open\([^)]*,\s*['"][wa]|writeFileSync|appendFileSync|write_text|os\.(?:remove|unlink)\(|\b(?:rmSync|unlinkSync|rmtree)\(|(?<!std(?:out|err))\.write\(/;
/** Absolute or ./ paths into the repo or a worktree become repo-relative. Token by token with indexOf: linear on any input. */
const ROOT_RE = /^\/(?:home\/user|repo|workspace)\/Broadwayscore\//i; // another repo's scripts/ is not this repo's code
function normalizeToken(tok) {
  const wt = tok.lastIndexOf('.claude/worktrees/');
  if (wt >= 0) { const slash = tok.indexOf('/', wt + 18); return slash < 0 ? tok : tok.slice(slash + 1); }
  return tok.replace(ROOT_RE, '').replace(/^\.\//, '');
}
function normalizePaths(c) {
  return c.split(/([\s'"=(<>]+)/).map((tok, i) => (i % 2 ? tok : normalizeToken(tok))).join('');
}
/** Split on && || ; | and newlines that sit outside quotes (a sed script 's/a/b/;s/c/d/' stays whole). */
function splitClauses(c) {
  const out = []; let cur = ''; let q = '';
  for (let i = 0; i < c.length; i++) {
    const ch = c[i];
    if (q) { cur += ch; if (ch === q) q = ''; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur += ch; continue; }
    if (ch === ';' || ch === '\n' || (ch === '|' && c[i - 1] !== '>') || (ch === '&' && c[i - 1] !== '>' && c[i + 1] !== '>')) { out.push(cur); cur = ''; if (c[i + 1] === ch) i++; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}
/** PURE. One shell clause (no && ; | splitting left to do) that writes a tracked code file. */
function clauseEditsCode(cl) {
  // A trailing shell comment is not the destination; sudo, env A=1 and /bin/ prefixes do not change the command.
  const t = cl.replace(/\s#.*$/, '').trim().replace(/^(?:(?:sudo|env)\s+(?:-\S+\s+)*(?:\w+=\S*\s+)*)+/, '').replace(/^\/(?:usr\/)?s?bin\//, '');
  // sed/perl in place: -i anywhere in the clause (before or after the script), or --in-place.
  if (/^(?:sed|perl)\b/.test(t) && /\s(?:-\w*i\w*|--in-place)\b/.test(t) && TARGET_RE.test(t)) return true;
  // cp/mv/install: the destination is the last token, or the -t/--target-directory operand (the trailing
  // tokens are then sources). Not for rsync, where -t means "keep times".
  if (/^(?:cp|mv|install|rsync)\b/.test(t)) {
    if (/^install\b.*\s-\w*d\b/.test(t)) return false; // install -d makes directories, not files
    const tdir = /^rsync\b/.test(t) ? null : t.match(/\s(?:-[a-zA-Z]*t\s+|--target-directory[=\s]\s*)(\S+)/);
    if (tdir) return new RegExp(`^['"]?${CODE_TOKEN}`).test(tdir[1]);
    const toks = t.split(/\s+/); // a trailing 2>/dev/null is not the destination (token-wise: linear on any input)
    while (toks.length > 1 && (/^\d*>>?&?/.test(toks[toks.length - 1]) || /^\d*>>?&?$/.test(toks[toks.length - 2] || ''))) {
      toks.pop();
    }
    const last = toks.pop();
    return new RegExp(`^['"]?${CODE_TOKEN}`).test(last);
  }
  if (/^(?:git(?:\s+-C\s+\S+)?\s+apply|patch)\b/.test(t)) return !/\s--(?:check|stat|numstat|summary)\b/.test(t);
  // > >> and tee: the token right after the operator.
  // tee writes every file it names, not only the first.
  const tee = /\btee\s/.exec(t);
  if (tee && t.slice(tee.index + 4).split(/[<>]/)[0].split(/\s+/).some((x) => new RegExp(`^['"]?${CODE_TOKEN}`).test(x))) return true;
  return new RegExp(String.raw`>>?\|?\s*['"]?${CODE_TOKEN}`).test(t);
}
/** PURE. Does one shell command write a tracked code file? Quoted prose (commit messages, PR bodies) is not a target. */
export function shellEditsCode(command) {
  const raw = normalizePaths(String(command || ''));
  // runShellCode drops heredoc bodies and whitespace-holding quotes, keeping real shell (and bash -c bodies).
  if (splitClauses(runShellCode(raw)).some(clauseEditsCode)) return true;
  // A python/node script writing a file: the write call and a code path in the same command.
  return SCRIPT_WRITE_RE.test(raw) && TARGET_RE.test(raw);
}

/**
 * PURE (BRO-8026). The command text to read edited PATHS from. Shell edits (sed -i, redirects) read from the shell code
 * only, so a path named inside a heredoc body is text, not an edit. A python/node script write keeps the raw command:
 * its target lives inside the quoted script body, which runShellCode drops.
 */
export function editPathText(command) {
  const raw = String(command || '');
  return SCRIPT_WRITE_RE.test(normalizePaths(raw)) ? raw : (runShellCode(normalizePaths(raw)) || '');
}

/** Top-level comma-split arguments of the call whose "(" is at `open` (strings and nesting respected); null if unbalanced. */
function callArgs(c, open) {
  const out = []; let depth = 0, cur = '', q = null;
  for (let i = open; i < c.length; i++) {
    const ch = c[i];
    if (q) { cur += ch; if (ch === '\\') { cur += c[++i] ?? ''; } else if (ch === q) q = null; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) { if (depth++ > 0) cur += ch; continue; }
    if (')]}'.includes(ch)) { if (--depth === 0) { out.push(cur.trim()); return out; } cur += ch; continue; }
    if (ch === ',' && depth === 1) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  return null;
}

/**
 * PURE (BRO-7330). For a python/node script that writes files, the paths it WRITES, or null when they cannot all be read.
 * Conservative: null (caller keeps the old broad reading) when there is no write call, when any write-like call has a first
 * argument that is not a literal (or a variable assigned a literal), or when the script copies/renames/spawns anything.
 * A missed edit is worse than a spurious one, so every doubt resolves to null.
 */
export function scriptWriteTargets(command) {
  const c = String(command || '');
  if (/\b(?:copy2?|copyfile|copyFile(?:Sync)?|cpSync|truncate(?:Sync)?|openSync|writeSync|outputFile(?:Sync)?|rename(?:Sync)?|move|replace|symlink|link|subprocess|Popen|spawn\w*|exec\w*|system|check_output|check_call|run|remove|unlink(?:Sync)?|rm(?:Sync)?|rmtree)\s*\(/.test(c.replace(/(?<!\bos)\.replace\s*\(/g, ''))) return null;
  // Writers whose target this reader does not follow: keep the broad read.
  if (/\bfileinput\b|\.to_[a-z]+\s*\(/.test(c)) return null;
  const found = new Set();
  let writes = 0;
  const literalOf = (a) => { const m = /^(?:Path\(\s*)?(['"])([^'"\n]+)\1\s*\)?$/.exec(a || ''); return m ? m[2] : null; };
  const targetOf = (a) => {
    const l = literalOf(a); if (l) return l;
    if (!/^[A-Za-z_]\w*$/.test(a || '')) return null;
    const hits = [...c.matchAll(new RegExp(String.raw`\b${a}\s*=\s*(?:Path\(\s*)?(['"])([^'"\n]+)\1`, 'g'))];
    return hits.length === 1 ? hits[0][2] : null;
  };
  for (const m of c.matchAll(/(?<![\w.])open\s*\(|\b(?:writeFileSync|appendFileSync|writeFile|appendFile|createWriteStream)\s*\(|\.(?:write_text|write_bytes)\s*\(|\.open\s*\(/g)) {
    const at = m.index + m[0].length - 1;
    const args = callArgs(c, at);
    if (!args) return null;
    const isOpen = /open\s*\($/.test(m[0]);
    if (m[0].startsWith('.')) {
      // receiver.write_text(..) / receiver.open('w'): the receiver must be Path('literalOf') or a variable we can targetOf.
      const before = c.slice(Math.max(0, m.index - 200), m.index);
      const rm = /(Path\(\s*['"][^'"\n]+['"]\s*\)|[A-Za-z_]\w*)\s*$/.exec(before);
      // fs.open / io.open / codecs.open take a path first, not a mode: not readable here.
      if (m[0].startsWith('.open') && /\b(?:fs|promises|io|codecs|os|gzip)\s*$/.test(before)) return null;
      if (m[0].startsWith('.open')) { const mode = args.map((x) => x.replace(/^mode\s*=\s*/, '')).find((x) => /^['"]/.test(x));
        if (!mode) { if (args.some((x) => x && !/^(?:encoding|errors|newline|buffering)\s*=/.test(x))) return null; continue; } // computed mode: cannot tell
        if (!/[wax+]/.test(mode)) continue; }
      const t = rm && targetOf(rm[1]); if (!t) return null;
      found.add(t); writes++; continue;
    }
    if (isOpen) {
      const mk = args.find((x) => /^mode\s*=/.test(x));
      const mode = mk ? mk.replace(/^mode\s*=\s*/, '') : args[1];
      if (mode === undefined) continue; // open(path): read
      if (!/^['"][^'"]*['"]$/.test(mode)) return null;
      if (!/[wax+]/.test(mode)) continue;
    }
    const t = targetOf(args[0]); if (!t) return null;
    found.add(t); writes++;
  }
  return writes && found.size ? [...found] : null;
}

// BRO-9914: the Stop checks listed every code path a writing command NAMED, so `bash scripts/x.sh | tee /tmp/log` (or a
// scratch fixture quoting a path) read as an edit to scripts/x. Only written paths count; a target that cannot be read
// (variable, glob, xargs, git apply, computed script path) falls back to every named path, never to none.
/** Words and redirect operators of one shell clause; quotes are removed, so a quoted ">" is not a redirect. */
function shellTokens(clause) {
  const out = []; let cur = null; let q = '';
  const flush = () => { if (cur !== null) out.push({ w: cur }); cur = null; };
  for (let i = 0; i < clause.length; i++) {
    const ch = clause[i];
    if (q) { if (ch === q) q = ''; else cur += ch; continue; }
    if (ch === "'" || ch === '"') { q = ch; cur ??= ''; continue; }
    if (ch === '\\' && i + 1 < clause.length) { cur = (cur ?? '') + clause[++i]; continue; }
    if (ch === '#' && cur === null) break;
    if (ch === '>' || ch === '<') {
      if (/^(?:\d+|&)$/.test(cur || '')) cur = null; else flush();
      let op = ch; while (clause[i + 1] === '>' || clause[i + 1] === '<' || clause[i + 1] === '&') op += clause[++i];
      out.push({ op }); continue;
    }
    if (/\s/.test(ch) || ch === '(' && cur === null || ch === ')') { flush(); continue; }
    cur = (cur ?? '') + ch;
  }
  flush();
  return out;
}

const SCRATCH_RE = /^(?:\/tmp\/|\/dev\/|\$\{?TMPDIR\b)|\.(?:log|out|txt|pid)$/;
const PREFIX_WORDS = /^(?:do|then|else|if|while|!|\{|time|sudo|env|nohup|nice|timeout|command|\d+[smh]?|-\S*|\w+=.*)$/;

/** Paths one clause writes, resolved through `resolve`; `unknown` when a write target cannot be read. */
function clauseWrites(clause, resolve) {
  const paths = []; let unknown = false;
  const add = (word) => {
    const p = resolve(word);
    // '' is a quoted target with spaces that runShellCode blanked, e.g. "$(dirname x)/a.js".
    if (!p || /[$`*{}]/.test(p)) { if (!SCRATCH_RE.test(p) || (resolve.has('TMPDIR') && /TMPDIR/.test(p))) unknown = true; return null; }
    paths.push(normalizeToken(p)); return p;
  };
  const tokens = shellTokens(clause);
  const words = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    if (!t.op) { words.push(t.w); continue; }
    const target = tokens[i + 1]?.w;
    if (target === undefined) continue;
    i++;
    if (t.op.includes('>') && !(t.op.endsWith('&') && /^(?:\d+|-)$/.test(target))) add(target);
  }
  let at = 0;
  while (at < words.length && PREFIX_WORDS.test(words[at])) at++;
  let name = String(words[at] || '').replace(/^.*\//, '');
  let args = words.slice(at + 1);
  if (name === 'git') {
    while (/^-[Cc]$/.test(args[0] || '')) args = args.slice(2);
    if (args[0] === 'mv') { name = 'mv'; args = args.slice(1); } else if (args[0] === 'apply') name = 'patch';
  }
  const inPlace = (list) => list.some((x) => /^(?:-[nrEszplw0]*i.*|--in-place(?:=.*)?)$/.test(x));
  if (name === 'rm') args.filter((x) => !x.startsWith('-')).forEach(add);
  // Restoring an older version changes the file; checking out origin/main or HEAD is a sync.
  else if (name === 'git' && args[0] === 'checkout' && /[~^]|^[0-9a-f]{7,40}$/.test(args[1] || '')) args.slice(2).filter((x) => x !== '--').forEach(add);
  else if (name === 'tee') args.filter((x) => !x.startsWith('-')).forEach(add);
  else if ((name === 'sed' || name === 'perl') && inPlace(args)) {
    // Every operand that is not a script: guessing which one is the script dropped the first file when the script was
    // blanked (it held spaces) or attached to its flag. A stray script word is harmless, a dropped file is not.
    const files = [];
    for (let i = 0; i < args.length; i++) {
      if (/^(?:-[a-zA-Z]*[ef]|--expression|--file)$/.test(args[i])) { i++; continue; }
      if (args[i] && !args[i].startsWith('-') && !/^[sy]([\/|#,@:!]).*\1/.test(args[i])) files.push(args[i]);
    }
    if (!files.length) unknown = true;
    files.forEach(add);
  } else if (/^(?:cp|mv|install|rsync)$/.test(name)) {
    const pos = []; let dest = null;
    for (let i = 0; i < args.length; i++) {
      if (name !== 'rsync' && /^(?:-[a-zA-Z]*t|--target-directory)$/.test(args[i])) dest = args[++i];
      else if (name !== 'rsync' && args[i].startsWith('--target-directory=')) dest = args[i].slice(19);
      else if (!args[i].startsWith('-')) pos.push(args[i]);
    }
    const targetDir = dest !== null;
    dest ??= pos.pop();
    if (dest !== undefined) {
      const to = add(dest);
      // Into a directory the written files are dir/<source name>.
      if (to !== null && (targetDir || pos.length > 1 || /\/$|^\.{1,2}$/.test(to) || !/\.\w+$/.test(to))) {
        for (const src of pos) { const from = resolve(src); if (!from || /[$`*{}]/.test(from)) unknown = true; else paths.push(normalizeToken(`${to.replace(/\/$/, '')}/${from.replace(/\/$/, '').replace(/^.*\//, '')}`)); }
      }
      if (name === 'mv') pos.forEach(add);
    }
  } else if (name === 'patch') { if (!args.some((x) => /^--(?:check|stat|numstat|summary|dry-run)$/.test(x))) unknown = true; }
  else {
    // Writers this cannot follow: xargs/find running an editor, formatters, awk in place, truncate, dd.
    const rest = [name, ...args];
    if (rest.some((x, i) => /(?:^|\/)(?:sed|perl)$/.test(x) && inPlace(rest.slice(i + 1)))
      || rest.some((x) => /^(?:--write|--fix|inplace|truncate|dd)$/.test(x))
      || (name === 'xargs' && rest.some((x) => /^(?:tee|cp|mv)$/.test(x)))) unknown = true;
  }
  return { paths, unknown };
}

/**
 * PURE (BRO-9914). The text naming what one shell command WROTE, one path per line. When any write target cannot be
 * read it is editPathText (every path the command names).
 */
export function writtenPathText(command) {
  // A backslash-newline joins one command; split there, the second line's targets were dropped.
  const raw = String(command || '').replace(/\\\r?\n/g, ' ');
  const norm = normalizePaths(raw);
  const code = (runShellCode(norm) || '').replace(/>\|/g, '>'); // the tokenizer reads >| as >
  const vars = new Map();
  for (const m of code.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=(?:"([^"\n]*)"|'([^'\n]*)'|([^\s;&|)]*))/g)) {
    const value = m[2] ?? m[3] ?? m[4];
    vars.set(m[1], vars.has(m[1]) && vars.get(m[1]) !== value ? null : value);
  }
  // `sudo -u x tee f` and `x=$(sed -i ...)` hide the command name from the clause reader: keep the broad read.
  if (/\bsudo\s+(?:-\S+\s+)*-u\b|\w="?\$\(\s*(?:sed|perl|tee|cp|mv|rm)\b/.test(norm)) return editPathText(raw);
  const resolve = (w) => String(w).replace(/\$\{(\w+)\}|\$(\w+)/g, (all, a, b) => {
    const v = vars.get(a || b);
    return v && !/[$`]/.test(v) ? v : all;
  });
  resolve.has = (name) => vars.has(name);
  const out = [];
  // A heredoc that only writes a scratch file runs nothing: script writes need an interpreter in the shell code.
  if (SCRIPT_WRITE_RE.test(norm) && TARGET_RE.test(norm) && /(?:^|[\s;&|(/])(?:python[\d.]*|node|tsx|ruby|deno|bun)(?=\s|$)/.test(code)) {
    const targets = scriptWriteTargets(raw);
    if (!targets) return editPathText(raw);
    out.push(...targets.map(normalizeToken));
  }
  for (const clause of splitClauses(code)) {
    const { paths, unknown } = clauseWrites(clause, resolve);
    if (unknown) return editPathText(raw);
    out.push(...paths);
  }
  return out.join('\n');
}

/** PURE. Did the session edit tracked code (not only data/ or memory)? */
export function editedCode(events) {
  return events.some((e) => e.kind === 'assistant_tool_use' && (
    (/^(?:Edit|Write|NotebookEdit)$/.test(e.name || '') && CODE_PATH_RE.test(repoRelative(e.input?.file_path)))
    || (e.name === 'Bash' && shellEditsCode(e.input?.command))));
}

/** PURE. The `--record` commands this session ran that really ran (answered, not an error), with their event index. */
export function recordRuns(events) {
  const answers = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_use_id, e]));
  return events
    .map((e, i) => ({ e, i }))
    .filter(({ e }) => e.kind === 'assistant_tool_use' && e.name === 'Bash')
    .map(({ e, i }) => ({ index: i, command: runShellCode(e.input?.command) || '', result: answers.get(e.id) }))
    // --check exits 10 on a flagged retro, which the harness may report as an error: a flagged run still ran.
    .filter((x) => RECORD_RE.test(x.command) && x.result && (!x.result.isError || /RETRO REQUIRED/.test(String(x.result.content || ''))));
}

// BRO-7729: a --record row lives in the checkout's data/audit/session-retro.jsonl until a land push carries it to
// main; the weekly rollup reads main. A session (2026-11-17) recorded, committed the row only to its claude/ branch
// and closed SAFE TO ARCHIVE: the gate passed and the loop never saw it. So the last record run must be followed by a
// commit that takes the ledger (git add of it, data/audit, -A, ., --all, or commit -a) and then a land push.
// git with any global options (-C dir, -c k=v, --no-pager) before the subcommand.
const GIT = String.raw`\bgit\s+(?:(?:-[Cc]\s+\S+|--[\w-]+)\s+)*`;
// Stages the ledger: add of it, data/audit, -A/--all/-u/., or commit -a/--all/naming it (which also commits).
const stageRe = (file) => new RegExp(`${GIT}(?:add\\b[^\\n;&|]*(?:${file}|data\\/audit\\/?(?:\\*(?:\\.jsonl)?)?(?=[\"'\\s;&|]|$)|\\s(?:-A|--all|-u|--update|\\.)(?=\\s|$))|commit\\b[^\\n;&|]*(?:\\s-[a-zA-Z]*a[a-zA-Z]*\\b|\\s--all\\b|${file}))`);
const RETRO_FILE = String.raw`session-retro\.jsonl`;
const COST_FILE = String.raw`claude-session-cost\.jsonl`;
const COMMIT_RE = new RegExp(`${GIT}commit\\b(?![^\\n;&|]*--dry-run)`);
const OTHER_REPO_RE = /broadway-scorecard-data|broadway-review-texts|BroadwayScorecard-app/i; // their ledgers are not this one
/** PURE. [{ index, stages, commits }] for each successful event that stages or commits the ledger (an API write to land/ does both). */
function ledgerEvents(events, file) {
  const STAGE = stageRe(file);
  const answers = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_use_id, e]));
  const out = [];
  events.forEach((e, i) => {
    if (e.kind !== 'assistant_tool_use') return;
    const r = answers.get(e.id);
    if (!r || r.isError) return; // a failed commit ("nothing to commit") carries nothing
    if (e.name === 'Bash') {
      const c = runShellCode(e.input?.command) || '';
      if (OTHER_REPO_RE.test(c)) return;
      const stages = STAGE.test(c);
      const commits = COMMIT_RE.test(c);
      if (stages || commits) out.push({ index: i, stages, commits });
    } else if (/^mcp__github__(?:push_files|create_or_update_file)$/.test(e.name || '') && String(e.input?.branch || '').startsWith('land/')
      && new RegExp(file).test(JSON.stringify(e.input || {}))) {
      // An API write only carries the row if it goes to a land/ branch (a claude/ branch is the incident shape).
      out.push({ index: i, stages: true, commits: true });
    }
  });
  return out;
}
/** PURE. Index of the first commit that carries the ledger staged at or after `from`, or undefined. */
export function ledgerCommitIndex(events, from, file = RETRO_FILE) {
  const ev = ledgerEvents(events, file).filter((x) => x.index >= from);
  const stage = ev.find((x) => x.stages);
  if (!stage) return undefined;
  return ev.find((x) => x.index >= stage.index && x.commits)?.index;
}
/** PURE. Did a land push carry the row of the record run at `recordIndex`? Record, stage, commit, land push, in that
 *  order; one command may chain any of them (`--record && git commit -am r && git push … land/x`). */
export function recordReachedLand(events, recordIndex, file = RETRO_FILE) {
  const commit = ledgerCommitIndex(events, recordIndex, file);
  return commit !== undefined && landedPushIndices(events).some((i) => i >= commit);
}

// BRO-7729 cousin: the cost row (record-claude-session-cost.js, wrap-up BRO-6504) has the same shape and no gate at all:
// 5 sessions on main's cost ledger since 2026-11-17 against ~24 code-landing sessions. Same rule: it ran, and a land
// push after it carried data/audit/claude-session-cost.jsonl.
const COST_RE = /record-claude-session-cost\.js\b[^\n;&|]*--from-json\b/;
/** PURE. Event indices of cost-row runs that succeeded. */
export function costRuns(events) {
  const answers = new Map(events.filter((e) => e.kind === 'tool_result').map((e) => [e.tool_use_id, e]));
  const out = [];
  events.forEach((e, i) => {
    if (e.kind !== 'assistant_tool_use' || e.name !== 'Bash') return;
    const r = answers.get(e.id);
    if (r && !r.isError && COST_RE.test(runShellCode(e.input?.command) || '') && /\b[1-9]\d* row\(s\) written/.test(String(r.content || ''))) out.push(i);
  });
  return out;
}

// BRO-8078: the Stop gate above is the only thing that makes a session record its retro and cost rows, and it can be
// skipped by design: it fires only on a SAFE TO ARCHIVE / ACTION NEEDED close, gives up after MAX_NUDGES, fails open, and
// never sees a session that ended without a close (killed, context ended, a worker). Audit 2026-11-21T18:00Z on:
// 9 of 33 cloud landing sessions had no retro row and 17 no cost row. This is the backstop that cannot be skipped: the daily
// landed-change-proof audit calls findRecordGaps over every cloud session that landed code at least a day ago and writes
// one gap row per missing record (data/audit/session-record-gaps.jsonl) with a NAMED reason. A gap row is not a fake
// retro or a $0 cost (both would corrupt the rollups); it is the "named reason" that makes the gap visible and closed.
// A real row that arrives later wins: gap rows only count while no real row exists.
export const GAP_LEDGER = 'data/audit/session-record-gaps.jsonl';
export const GAP_REASON = 'no row on main one day after the session landed code: it closed without recording (Stop gate not reached, skipped or out of nudges)';
const webId = (v) => (String(v || '').match(/session_[A-Za-z0-9]+/) || [])[0] || null;
/** PURE. landed: [{ session, landedDay }] (cloud sessions that landed code). Rows are the three ledgers' parsed lines.
 *  -> [{ session, landedDay, kind: 'retro'|'cost', reason }] for each record that is missing and not yet named as a gap.
 *  `asOf` is the audit day; a session that landed on or after it is still running or inside its grace day. */
export function findRecordGaps({ landed, retroRows = [], costRows = [], gapRows = [], ledgerSessions = [], asOf }) {
  // Same legacy matching as retroCoverageGaps (BRO-7911): rows before webSessionId existed match by a linked commit sha, and a
  // session whose own commit touched the retro ledger (ledgerSessions: Claude-Session trailers) is covered.
  const retro = new Set([...retroRows.map((r) => webId(r.webSessionId)), ...ledgerSessions.map(webId)].filter(Boolean));
  const linked = [];
  for (const r of retroRows) for (const l of r.links || []) if (/^[0-9a-f]{7,40}$/.test(l)) linked.push(l);
  const cost = new Set(costRows.map((r) => webId(r.session)).filter(Boolean));
  const named = new Set(gapRows.map((g) => `${webId(g.session)}\u0000${g.kind}`));
  // Latest landing first, THEN the grace cutoff: a session that landed yesterday and again today is still inside its grace.
  const seen = new Map();
  for (const l of landed || []) {
    const id = webId(l.session);
    if (!id || !l.landedDay) continue;
    const cur = seen.get(id) || { landedDay: '', shas: [] };
    if (l.landedDay > cur.landedDay) cur.landedDay = l.landedDay;
    if (l.sha) cur.shas.push(String(l.sha));
    seen.set(id, cur);
  }
  const out = [];
  for (const [session, { landedDay, shas }] of seen) {
    if (asOf && landedDay >= asOf) continue;
    const retroOk = retro.has(session) || shas.some((sha) => linked.some((l) => sha.startsWith(l)));
    if (!retroOk && !named.has(`${session}\u0000retro`)) out.push({ session, landedDay, kind: 'retro', reason: GAP_REASON });
    if (!cost.has(session) && !named.has(`${session}\u0000cost`)) out.push({ session, landedDay, kind: 'cost', reason: GAP_REASON });
  }
  return out;
}

const MSG = {
  norow: 'Retro missing: this session landed code but never ran `node scripts/lib/session-retro.js --check --record`. Run it (it reads the transcript: edit-to-end time, hook blocks by hook, land refusals, bypasses), then turn each finding into a fix now or a card and re-run with `--record --fixes=BRO-N,<sha>` (or `--no-action="<why nothing needs a fix>"`). Then close again. Bypass (own token, not shared with other gates): NO-RETRO: <reason, 10+ chars>.',
  unlanded: 'Retro not on main: the last `session-retro.js --record` row was never carried to main by a land push after it (a row left in a worktree or on a claude/ branch is invisible to the weekly rollup). Commit it and land it: `git add data/audit/session-retro.jsonl && git commit -m "retro: session row"`, then `git push origin HEAD:refs/heads/land/<name>` and follow the Land run. Next time run --record before your final land push so it rides that push. Bypass (own token, not shared with other gates): NO-RETRO: <reason, 10+ chars>.',
  nocost: 'Cost row missing: this session landed code but never recorded its spend. Call get_session with no session_id, save the result to a scratchpad file, run `node scripts/record-claude-session-cost.js --from-json=<file> --cards=BRO-N`, then commit `data/audit/claude-session-cost.jsonl` and land it with the retro row (`git push origin HEAD:refs/heads/land/<name>`). Bypass (the same NO-RETRO token as the retro check): NO-RETRO: <reason, 10+ chars>.',
  costunlanded: 'Cost row not on main: the last `record-claude-session-cost.js` row was never carried to main by a land push after it (a claude/ branch push does not count). Commit `data/audit/claude-session-cost.jsonl` and land it: `git push origin HEAD:refs/heads/land/<name>`. Bypass (the same NO-RETRO token as the retro check): NO-RETRO: <reason, 10+ chars>.',
  nolink: 'Retro not closed: the retro row crossed a threshold ("RETRO REQUIRED") but links no fix or card. For each finding fix it now (guard, test, hook) or file a card, then re-run `node scripts/lib/session-retro.js --record --fixes=BRO-N,<sha>` (or `--no-action="<why nothing needs a fix>"` when the long time or many blocks were idle or expected). A memory note is not a fix. Bypass (own token, not shared with other gates): NO-RETRO: <reason, 10+ chars>.',
};

/** PURE Stop-hook decision. -> { decision: 'allow'|'block', reason, message? } */
export function stopHookDecision({ lastMessage = '', events = null, env = process.env, hasGetSession = false }) {
  if (env.CLAUDE_CODE_REMOTE !== 'true') return { decision: 'allow', reason: 'not a cloud session' };
  if (env.RETRO_COVERAGE_STOP_DISABLE === '1') return { decision: 'allow', reason: 'RETRO_COVERAGE_STOP_DISABLE=1' };
  if (!claimsClose(lastMessage)) return { decision: 'allow', reason: 'not claiming SAFE TO ARCHIVE or ACTION NEEDED' };
  if (/NO-RETRO:\s*\S.{8,}/.test(lastMessage)) return { decision: 'allow', reason: 'NO-RETRO bypass' };
  if (!events || events.length === 0) return { decision: 'allow', reason: 'no transcript (fails open)' };
  if (landedPushIndices(events).length === 0) return { decision: 'allow', reason: 'nothing landed' };
  if (!editedCode(events)) return { decision: 'allow', reason: 'no tracked code edited (data-only)' };
  const runs = recordRuns(events);
  if (runs.length === 0) return { decision: 'block', reason: 'landed code, no retro --record run', message: MSG.norow };
  const flagged = runs.some((r) => /RETRO REQUIRED/.test(String(r.result.content || '')));
  if (flagged && !runs.some((r) => LINK_RE.test(r.command))) return { decision: 'block', reason: 'retro crossed a threshold, no --fixes/--no-action', message: MSG.nolink };
  if (!recordReachedLand(events, runs[runs.length - 1].index)) return { decision: 'block', reason: 'retro row never carried to main by a land push', message: MSG.unlanded };
  // Only a session that had the get_session tool can record its cost (wrap-up: "No get_session tool: skip").
  if (hasGetSession && env.COST_ROW_GATE !== 'off') {
    const cost = costRuns(events);
    if (cost.length === 0) return { decision: 'block', reason: 'landed code, no cost row recorded', message: MSG.nocost };
    if (!recordReachedLand(events, cost[cost.length - 1], COST_FILE)) return { decision: 'block', reason: 'cost row never carried to main by a land push', message: MSG.costunlanded };
  }
  return { decision: 'allow', reason: flagged ? 'retro closed with links' : 'retro recorded, no threshold crossed' };
}

export const MAX_NUDGES = 3;

const GET_SESSION = 'mcp__claude-code-remote__get_session';
/** PURE. True when the session was offered `name` (a prompt_snapshot / tool-listing attachment names it) or called it.
 *  A plain substring scan is wrong: a session that only read or grepped this file would carry the name too. */
export function transcriptHasTool(text, name) {
  for (const line of String(text).split('\n')) {
    if (!line.includes(name)) continue;
    let d; try { d = JSON.parse(line); } catch { continue; }
    // Only a real tool-list entry counts (ship-check P2): a name in removedNames, a system-prompt mention or a
    // longer sibling name (…get_session_cost) must not switch the cost gate on.
    const a = d.type === 'attachment' ? d.attachment || {} : null;
    if (a && a.type === 'prompt_snapshot' && Array.isArray(a.tools) && a.tools.some((t) => t?.name === name)) return true;
    if (a && /^deferred_tools/.test(String(a.type || '')) && [a.addedNames, a.readdedNames].some((l) => Array.isArray(l) && l.includes(name))) return true;
    const content = d.type === 'assistant' ? d.message?.content : null;
    if (Array.isArray(content) && content.some((c) => c?.type === 'tool_use' && c.name === name)) return true;
  }
  return false;
}

function logHit(entry) {
  try {
    const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '.cache');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'retro-coverage-stop.log'), JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n');
  } catch { /* best effort */ }
}

export function main(argv, { env = process.env } = {}) {
  if (!argv.includes('--stop-hook')) {
    process.stderr.write('usage: retro-coverage-stop.mjs --stop-hook  (reads the Stop hook JSON on stdin)\n');
    return 0;
  }
  let input = {};
  try { input = JSON.parse(fs.readFileSync(0, 'utf8') || '{}'); } catch { return 0; }
  const tp = input.transcript_path;
  if (!tp || !fs.existsSync(tp)) return 0;
  let hasGetSession = false; // unknown -> skip the cost check
  try { hasGetSession = transcriptHasTool(fs.readFileSync(tp, 'utf8'), GET_SESSION); } catch { /* fail open */ }
  const d = stopHookDecision({ lastMessage: input.last_assistant_message || '', events: walkTranscript(tp), env, hasGetSession });
  if (d.decision !== 'block') return 0;
  const counter = path.join(os.tmpdir(), `retro-coverage-stop-${createHash('sha1').update(tp + '\u0000' + d.reason).digest('hex').slice(0, 12)}`);
  // BRO-7729: one nudge let a session close again with the gap still open (2026-11-17: a flagged, unlinked retro
  // closed SAFE TO ARCHIVE). Now up to MAX_NUDGES blocks per transcript per reason, so the way past is the fix or a
  // logged NO-RETRO reason; the cap still means it can never loop a session forever.
  let count = 0;
  try { count = parseInt(fs.readFileSync(counter, 'utf8'), 10) || 0; } catch { /* first time */ }
  logHit({ session: input.session_id || null, blocked: count < MAX_NUDGES, nudge: count + 1, reason: d.reason });
  if (count >= MAX_NUDGES) return 0;
  try { fs.writeFileSync(counter, String(count + 1)); } catch { /* best effort */ }
  process.stderr.write((count > 0 ? `(Repeat ${count + 1} of ${MAX_NUDGES}: closing again does not clear this. Do the step below, or write NO-RETRO: <reason> in your closing.)\n` : '') + d.message + '\n');
  return 2;
}

if (isMainModule(import.meta.url)) {
  let code = 0;
  try { code = main(process.argv.slice(2)); } catch (e) {
    process.stderr.write(`retro-coverage-stop: internal error (failing open): ${e && e.message}\n`);
  }
  process.exitCode = code;
}
