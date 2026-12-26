'use strict';
// scripts/lib/skeptic-check-validate.js (BRO-8998): only hand a session a skeptic `check:` it can safely run.
//
// The skeptic reviewer (BRO-7839, skeptic-review-stop.mjs) is an LLM. On 2026-12-08 it told one session three times to
// run `node --test tests/unit/recheck-stamp.test.mjs` (the file is scripts/lib/recheck-stamp.test.mjs) and
// `node scripts/board-report.js --live` (no such flag), and asked it to "test" record-owner-answer.js by writing a fake
// owner answer on a real card. Each wrong check can cost a session a blocked close. Every proposed check now passes
// through validateCheck():
//   - a repo path (scripts/ src/ tests/ .github/ supabase/) must exist; a missing one is repaired when exactly one file
//     in those trees has its basename, otherwise the check is dropped;
//   - `node <script> --flag`: the flag must appear in the script or a file it directly requires/imports;
//   - a check that writes to Linear, records an owner answer, sends email, posts, pushes, deploys or spends money
//     (a POST/data curl) is dropped.
// validateGaps() demotes a gap whose check was dropped to minor, so it cannot block on its own (the concern stays
// visible in the minor list). review-coverage.mjs passes validateCheck to evaluateGapAnswers so the --record and land
// gates agree with the Stop hook on reports printed before this existed.
//
// Kill switch: SKEPTIC_CHECK_VALIDATE_DISABLE=1 (checks pass through unchanged).

const fs = require('fs');
const path = require('path');
const { splitUnquoted } = require('./shell-split-unquoted.js');
const { hasHelpFlag } = require('./cli-help.js');

const CODE_DIRS = ['scripts', 'src', 'tests', '.github', 'supabase'];
const SKIP_DIRS = new Set(['node_modules', '.next', '.cache', 'worktrees', '.git', 'out']);
const PATH_RE = /^(?:\.\/)?((?:scripts|src|tests|\.github|supabase)\/[\w.@/-]*[\w-]\.(?:m?[jt]sx?|cjs|sh|py|json|ya?ml|sql))$/;
const SOURCE_EXT_RE = /\.(?:m?js|cjs)$/;

/** Shell-ish tokens of one command segment: quotes stripped, `quoted` kept so a quoted pattern is not read as a path. */
function tokens(segment) {
  // BRO-9434: an env assignment with a quoted value (`SCHEDULE='0 6 * * *'`) is one word; elsewhere the old split stands
  // (an apostrophe in prose, `don't`, must not open a quote).
  const out = [];
  const re = /([A-Za-z_][A-Za-z0-9_]*=)(?:"([^"]*)"|'([^']*)')(?=\s|$)|"([^"]*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(segment)) !== null) {
    if (m[1] !== undefined) out.push({ v: m[1] + (m[2] !== undefined ? m[2] : m[3]), q: false });
    else if (m[6] !== undefined) out.push({ v: m[6], q: false });
    else out.push({ v: m[4] !== undefined ? m[4] : m[5], q: true });
  }
  return out;
}

/** Command word index: skip leading VAR=value assignments and `env`/`time`/`timeout N` wrappers. */
function commandStart(toks) {
  let i = 0;
  for (;;) {
    const t = toks[i]?.v;
    if (t === undefined) return i;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || t === 'env' || t === 'time' || t === 'sudo') { i++; continue; }
    if (t === 'timeout') { i += /^\d/.test(toks[i + 1]?.v || '') ? 2 : 1; continue; }
    return i;
  }
}

/** For `node [node-flags] <script> args...`: { script, scriptAt } (script null when it is `node --test`, `node -e`...). */
function nodeScript(toks, at) {
  for (let i = at + 1; i < toks.length; i++) {
    const t = toks[i].v;
    if (t === '-e' || t === '--eval' || t === '-p' || t === '--print' || t === '--test') return { script: null, scriptAt: -1 };
    if (t.startsWith('-')) continue;
    return { script: t, scriptAt: i };
  }
  return { script: null, scriptAt: -1 };
}

const READ_VERBS = new Set(['find', 'get', 'show', 'list', 'view', 'search', 'status', '--probe', '--list', '--help', '-h']);
/** First non-option word after `git`/`gh` (skips `-C dir`, `-c k=v`, `--git-dir=x`, `-R repo`). */
function subcommand(toks, at) {
  for (let i = at + 1; i < toks.length; i++) {
    const v = toks[i].v;
    if (/^(?:-C|-c|-R|--repo)$/.test(v)) { i++; continue; }
    if (v.startsWith('-')) continue;
    return { word: v, at: i };
  }
  return { word: '', at: toks.length };
}
/** Why running this segment would change something outside the container, or null. */
function unsafeReason(seg, toks, at) {
  if (/\bapi\.linear\.app\b/.test(seg) && !/^\s*(?:grep|rg|cat|echo)\b/.test(seg)) return 'it would call the Linear API';
  if (/\bapi\.resend\.com\b|\/broadcasts\b[^\s]*\/send\b/.test(seg)) return 'it would send email';
  const cmd = toks[at]?.v || '';
  const base = path.basename(cmd);
  if (base === 'git' && subcommand(toks, at).word === 'push') return 'it would push to GitHub';
  if (base === 'gh') {
    const sub = subcommand(toks, at);
    const rest = toks.slice(sub.at).map((t) => t.v).join(' ');
    if (/^(?:workflow run|run (?:rerun|cancel)|pr (?:merge|create|close|comment|edit|review|ready|reopen)|issue (?:create|close|comment|edit|reopen)|release (?:create|edit|delete)|repo (?:create|delete|edit)|secret|variable)\b/.test(rest)) return 'it would change GitHub';
    // `gh api` sends a POST as soon as it has a field or a body, not only with an explicit -X.
    if (sub.word === 'api' && toks.some((t, i) => (/^(?:-X|--method)$/.test(t.v) && /^(?:POST|PUT|PATCH|DELETE)$/i.test(toks[i + 1]?.v || '')) || /^(?:-f|-F|--field|--raw-field|--input)$/.test(t.v) || /^--(?:field|raw-field|input|method)=/.test(t.v) && !/^--method=GET$/i.test(t.v))) return 'it would change GitHub';
  }
  if ((base === 'vercel' && /\b(?:deploy|--prod|promote|alias|redeploy)\b/.test(seg)) || (base === 'supabase' && /\b(?:db push|functions deploy)\b/.test(seg))) return 'it would deploy';
  if (base === 'curl') {
    const write = toks.some((t, i) => (/^(?:-X|--request)$/.test(t.v) && /^(?:POST|PUT|PATCH|DELETE)$/i.test(toks[i + 1]?.v || ''))
      || /^-[a-zA-Z]*X(?:POST|PUT|PATCH|DELETE)$/i.test(t.v) || /^--request=(?:POST|PUT|PATCH|DELETE)$/i.test(t.v)
      || /^-[a-zA-Z]*[dFT]$/.test(t.v) || /^-[a-zA-Z]*[dFT]./.test(t.v) && !/^-[a-zA-Z]*X/.test(t.v)
      || /^--(?:data|data-raw|data-binary|data-urlencode|data-ascii|json|form|form-string|upload-file)(?:=|$)/.test(t.v));
    if (write) return 'it would send data to a live service (writes or spends money)';
  }
  if (base === 'node' || base === 'npx' || base === 'bash' || base === 'sh' || /\.(?:m?js|cjs|sh)$/.test(base)) {
    const { script } = base === 'node' ? nodeScript(toks, at) : { script: base === 'npx' || base === 'bash' || base === 'sh' ? toks[at + 1]?.v : cmd };
    const sb = path.basename(String(script || ''));
    const verb = toks.find((t, i) => i > at && toks[i - 1]?.v === script)?.v;
    if (sb === 'record-owner-answer.js') return 'it would record an owner answer';
    if (/^linear-(?:brain|session|next)\.js$/.test(sb) && !READ_VERBS.has(verb) && !toks.some((t) => t.v === '--dry-run')) return 'it would write to Linear';
    if (sb === 'notion-tasks-sync.js') return 'it would write to the board';
    if (sb === 'visual-approval.js' && verb === 'request') return 'it would ask the owner for an approval';
    if (/^send-[\w-]*\.js$/.test(sb) || /broadcast/.test(sb)) return 'it would send email';
    if (/social|buffer/i.test(sb) && /post|publish|send/i.test(sb)) return 'it would post publicly';
    if (toks.some((t) => /^--send(?:-to)?(?:=|$)/.test(t.v))) return 'it would send email';
  }
  return null;
}

// BRO-9434: `bash -n x.yml` can never pass (bash -n parses shell syntax only), so a session could not run the check and
// every honest answer to it was refused. A shell script is .sh/.bash/.zsh/.ksh or has no extension.
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const NOT_SHELL_EXT_RE = /\.(?:ya?ml|json|m?[jt]sx?|cjs|py|rb|md|sql|toml|txt|html|css)$/i;
/** Why `bash -n <file>` cannot check this file, or null. */
function shellSyntaxOnNonShell(toks, at) {
  if (!SHELLS.has(path.basename(toks[at]?.v || ''))) return null;
  let syntaxOnly = false;
  for (let i = at + 1; i < toks.length; i++) {
    const v = toks[i].v;
    if (v === '--') continue;
    if (/^-[a-zA-Z]+$/.test(v)) { if (v.includes('n')) syntaxOnly = true; if (v.includes('c')) return null; continue; }
    if (v.startsWith('-') || !/\.\w+$/.test(v)) continue; // option values (`-O extglob`) are not the script
    return syntaxOnly && NOT_SHELL_EXT_RE.test(v) ? `bash -n only parses shell syntax and ${v} is not a shell script, so this check can never pass` : null;
  }
  return null;
}

/** Why a check written as prose describes an unsafe action, or null. A test file run (`.test.`) is fine. */
function proseUnsafe(t) {
  if (/record-owner-answer/i.test(t) && !/record-owner-answer[\w-]*\.test\./i.test(t)) return 'it would record an owner answer';
  if (/\bowner(?:'s)? (?:answer|decision)\b/i.test(t) && /\b(?:fake|write|record|real card)\b/i.test(t)) return 'it would record an owner answer';
  if (/linear-(?:brain|session|next)\.js\b/.test(t) && /\b(?:create|update|comment|claim|close|dispatch)\b/i.test(t)) return 'it would write to Linear';
  if (/\breal (?:card|issue|linear)\b|\bon (?:a|the) live (?:card|board)\b/i.test(t)) return 'it would write to Linear';
  if (/send-opening-night-broadcast|api\.resend\.com|\bsend (?:a |the )?(?:real )?(?:email|broadcast)\b/i.test(t)) return 'it would send email';
  return null;
}

// The source text a script's flags could be defined in: the script plus files it directly requires/imports.
function scriptSources(abs, read) {
  const main = read(abs);
  if (main == null) return null;
  const out = [main];
  const re = /(?:require\(|from\s+|import\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
  let m;
  while ((m = re.exec(main)) !== null) {
    const base = path.resolve(path.dirname(abs), m[1]);
    for (const cand of [base, `${base}.js`, `${base}.mjs`, `${base}.cjs`, path.join(base, 'index.js')]) {
      const t = SOURCE_EXT_RE.test(cand) ? read(cand) : null;
      if (t != null) { out.push(t); break; }
    }
  }
  return out;
}
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function flagDefined(name, sources) {
  const n = esc(name);
  const re = new RegExp(`--${n}(?![\\w-])|['"\`]${n}['"\`]|(?:^|[\\s{,])${n}\\s*:`, 'm');
  return sources.some((s) => re.test(s));
}

/** Index of code files by basename, built once per root. */
const indexCache = new Map();
function basenameIndex(root, listDir) {
  if (indexCache.has(root)) return indexCache.get(root);
  const idx = new Map();
  const walk = (rel, depth) => {
    if (depth > 8) return;
    for (const ent of listDir(path.join(root, rel)) || []) {
      if (ent.dir) { if (!SKIP_DIRS.has(ent.name)) walk(path.join(rel, ent.name), depth + 1); continue; }
      const list = idx.get(ent.name) || [];
      list.push(path.join(rel, ent.name).split(path.sep).join('/'));
      idx.set(ent.name, list);
    }
  };
  for (const d of CODE_DIRS) walk(d, 0);
  indexCache.set(root, idx);
  return idx;
}

const realFs = {
  exists: (p) => { try { return fs.existsSync(p); } catch { return false; } },
  read: (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return null; } },
  listDir: (p) => { try { return fs.readdirSync(p, { withFileTypes: true }).map((d) => ({ name: d.name, dir: d.isDirectory() })); } catch { return null; } },
};

/**
 * Validate one proposed check.
 * @param check the reviewer's check text
 * @param opts { root (repo root, default cwd), exists, read, listDir (injectable for tests), env }
 * -> { status: 'ok'|'repaired'|'dropped'|'not-a-command', check, reason? }
 */
function validateCheck(check, opts = {}) {
  const text = String(check || '').trim();
  const env = opts.env || process.env;
  if (!text || env.SKEPTIC_CHECK_VALIDATE_DISABLE === '1') return { status: 'ok', check: text };
  const root = opts.root || process.cwd();
  const io = { ...realFs, ...opts };
  // Not this repo's checkout (a parent folder, another repo): paths cannot be judged, so only the safety rules apply.
  const pathsJudged = io.exists(path.join(root, 'scripts'));
  // A backticked command inside prose ("Run `node x.js` and confirm ...") is what gets judged.
  const cmds = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  const looksLikeCommand = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|[^\s'"])*\s+)*(?:node|npx|npm|bash|sh|git|gh|curl|grep|rg|cat|ls|jq|python3?|cd|tsc|vercel|supabase)\b/.test(text);
  const judged = cmds.length ? cmds : (looksLikeCommand ? [text] : []);
  let out = text;
  let repaired = false;
  // Prose around (or instead of) a command: a described write is as unsafe as a typed one, and a path it names must exist.
  const prose = cmds.length ? text.replace(/`[^`]+`/g, ' ') : (looksLikeCommand ? '' : text);
  if (prose) {
    const p = proseUnsafe(prose);
    if (p) return { status: 'dropped', check: text, reason: p };
    for (const raw of prose.split(/\s+/)) {
      const v = raw.replace(/^[("'[]+|[)"'\],.;:!?]+$/g, '');
      const pm = PATH_RE.exec(v);
      if (!pm || !pathsJudged || /[*?$<{]/.test(v) || io.exists(path.join(root, pm[1]))) continue;
      const hits = basenameIndex(root, io.listDir).get(path.basename(pm[1])) || [];
      if (hits.length !== 1) return { status: 'dropped', check: text, reason: 'it names a file that does not exist' };
      out = out.split(v).join(hits[0]);
      repaired = true;
    }
  }
  if (!judged.length) return repaired ? { status: 'repaired', check: out } : { status: 'not-a-command', check: text };
  for (const cmd of judged) {
    let base = root; // where relative paths resolve; null once a `cd` goes somewhere this cannot follow
    for (const rawSeg of splitUnquoted(cmd, { newline: true, background: true })) {
      const seg = rawSeg.trim();
      if (!seg) continue;
      const toks = tokens(seg);
      const at = commandStart(toks);
      if (toks[at]?.v === 'cd') {
        const dest = toks[at + 1]?.v || '';
        // A relative `cd scripts` is followed; an absolute, home or variable target is not (nothing after it is judged).
        base = base && dest && !/^[/~$-]/.test(dest) && !/[*?$]/.test(dest) ? path.join(base, dest) : null;
        continue;
      }
      const unsafe = unsafeReason(seg, toks, at);
      if (unsafe) return { status: 'dropped', check: text, reason: unsafe };
      const noParse = shellSyntaxOnNonShell(toks, at);
      if (noParse) return { status: 'dropped', check: text, reason: noParse };
      if (!pathsJudged || !base) continue;
      const moved = base !== root;
      const cmdWord = path.basename(toks[at]?.v || '');
      let patternSkipped = !/^(?:grep|rg|sed|awk)$/.test(cmdWord);
      for (let i = at + 1; i < toks.length; i++) {
        const t = toks[i];
        const prev = toks[i - 1]?.v || '';
        if (/^\d?>>?$|^&>$/.test(t.v) || /^(?:-o|--output|--out)$/.test(t.v)) { i++; continue; } // output target
        if (/^\d?>/.test(t.v) || prev === 'tee' || cmdWord === 'tee') continue;
        if (!patternSkipped && !t.v.startsWith('-')) { patternSkipped = true; continue; } // grep/sed pattern
        if (t.v.includes('=') || /[*?$<{]/.test(t.v)) continue; // flag value, glob, variable
        const pm = PATH_RE.exec(t.v);
        if (!pm) continue;
        const rel = pm[1];
        if (io.exists(path.join(base, rel))) continue;
        if (moved) return { status: 'dropped', check: text, reason: 'it names a file that does not exist' };
        const hits = basenameIndex(root, io.listDir).get(path.basename(rel)) || [];
        if (hits.length !== 1) return { status: 'dropped', check: text, reason: hits.length ? 'it names a file that does not exist (several files share that name)' : 'it names a file that does not exist' };
        out = out.split(t.v).join(hits[0]);
        t.v = hits[0];
        repaired = true;
      }
      // Flags of `node <script>`: each long flag must be one the script (or a file it imports) mentions.
      if (cmdWord === 'node') {
        const { script, scriptAt } = nodeScript(toks, at);
        // After `cd scripts`, `node lib/x.js` is scripts/lib/x.js: judge it from the repo root.
        const fromRoot = script && moved ? path.relative(root, path.join(base, script)) : script;
        if (moved && script && /\.(?:m?[jt]sx?|cjs)$/.test(script) && !fromRoot.startsWith('..') && !io.exists(path.join(root, fromRoot))) return { status: 'dropped', check: text, reason: 'it names a file that does not exist' };
        const sm = fromRoot && PATH_RE.exec(fromRoot);
        if (sm && SOURCE_EXT_RE.test(sm[1])) {
          const flags = [];
          for (let i = scriptAt + 1; i < toks.length; i++) {
            const v = toks[i].v;
            if (v === '--' || /^\d?>/.test(v)) break;
            if (/^--[\w][\w-]*/.test(v) && !toks[i].q) flags.push(v.replace(/=.*$/, ''));
          }
          const todo = flags.filter((f) => !hasHelpFlag([f]));
          if (todo.length) {
            const sources = scriptSources(path.join(root, sm[1]), io.read);
            if (sources) {
              const bad = todo.find((f) => !flagDefined(f.slice(2), sources));
              if (bad) return { status: 'dropped', check: text, reason: `it uses a flag (${bad}) the script does not accept` };
            }
          }
        }
      }
    }
  }
  return repaired ? { status: 'repaired', check: out } : { status: 'ok', check: out };
}

/**
 * Validate each gap's check. A repaired check replaces the original; a dropped one keeps the gap's concern but demotes
 * it to minor with `check: (no runnable check: <reason>)`, so it can never block on its own.
 * -> { gaps, results: [{ status, reason?, from?, to? }] }
 */
function validateGaps(gaps, opts = {}) {
  const results = [];
  const out = (gaps || []).map((g) => {
    if (!g || !g.check) { results.push({ status: 'empty' }); return g; }
    const r = validateCheck(g.check, opts);
    results.push({ status: r.status, ...(r.reason ? { reason: r.reason } : {}), ...(r.status !== 'ok' && r.status !== 'not-a-command' ? { from: g.check } : {}), ...(r.status === 'repaired' ? { to: r.check } : {}) });
    if (r.status === 'repaired') return { ...g, check: r.check };
    if (r.status === 'dropped') return { ...g, severity: 'minor', check: `(no runnable check: ${r.reason})`, droppedCheck: g.check };
    return g;
  });
  return { gaps: out, results };
}

/** Repo root for a session: the git toplevel of cwd when it has one, else cwd. */
function sessionRoot(cwd = process.cwd()) {
  let dir = path.resolve(cwd);
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.resolve(cwd);
    dir = up;
  }
}

module.exports = { validateCheck, validateGaps, sessionRoot, unsafeReason: (seg) => { const t = tokens(seg); return unsafeReason(seg, t, commandStart(t)); } };
