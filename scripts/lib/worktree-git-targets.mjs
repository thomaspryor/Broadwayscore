// Extra worktree-enforce targets for direct, literal Git removals and moves.
// The hook owns the policy. Don't execute shell input or guess pathspecs.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { splitShellCommands } from './push-command.mjs';

// Supported positive flags (git rm -h / git mv -h, Git 2.56). No value-taking
// options such as --pathspec-from-file. Unknown forms get no additional check.
const flag = { type: 'boolean' };
const common = { force: { ...flag, short: 'f' }, 'dry-run': { ...flag, short: 'n' }, sparse: flag };
const rm = { ...common, r: flag, quiet: { ...flag, short: 'q' }, cached: flag, 'ignore-unmatch': flag };
const mv = { ...common, k: flag, verbose: { ...flag, short: 'v' } };

// A missing or looping link must not discard the other operands.
function isDirectory(file) {
  try { return fs.lstatSync(file).isDirectory(); } catch { return false; }
}

function directory(base, name, physical = false) {
  if (!name || name.startsWith('-')) return null;
  try {
    // Bash cd is logical by default. Git -C uses chdir, which follows a
    // symlink before interpreting .. even when it points at another checkout.
    const raw = path.isAbsolute(name) ? name : base + '/' + name;
    const dir = fs.realpathSync.native(physical ? raw : path.resolve(raw));
    return isDirectory(dir) ? dir : null;
  } catch { return null; }
}

function targets(input) {
  // Only one direct command, optionally after "cd DIR &&". Exclude expansions,
  // newlines, globs, redirections and unpaired quotes before using the shared lexer.
  if (input.length > 128 * 1024 || /[^a-zA-Z0-9_./ \t'"&-]/.test(input) ||
      /['"]/.test(input.replace(/'[^']*'|"[^"]*"/g, ''))) return [];
  const parts = splitShellCommands(input);
  let base = process.cwd();
  if (parts.length === 2) {
    const { words, sep } = parts.shift();
    if (sep !== '&&' || words.length !== 2 || words[0] !== 'cd') return [];
    base = directory(base, words[1]);
  }
  if (!base || parts.length !== 1 || parts[0].sep) return [];
  const [program, ...args] = parts[0].words;
  if (program !== 'git') return [];
  if (args[0] === '-C') {
    base = directory(base, args[1], true);
    args.splice(0, 2);
  }
  const op = args.shift();
  if (!base || (op !== 'rm' && op !== 'mv')) return [];
  const { positionals, values } = parseArgs({ args, options: op === 'rm' ? rm : mv, strict: true, allowPositionals: true });
  if (values['dry-run'] || positionals.length < (op === 'rm' ? 1 : 2) || positionals.includes('')) return [];

  // Preserve the final component (possibly missing or a symlink). For a move
  // into a directory, also check every resulting path, e.g. mv data/CLAUDE.md .
  const paths = positionals.map(name => path.resolve(base, name));
  const last = paths.at(-1);
  const sources = op === 'mv' ? paths.slice(0, -1) : values.r ? paths.slice() : [];
  // Two ancestors can contain protected paths without being protected names:
  // the checkout itself and .github. Only expand sources, never a move's
  // destination directory (e.g. "git mv docs/a.md ." is fine).
  for (const src of sources) {
    if (path.basename(src) === '.github') paths.push(path.join(src, 'workflows'));
    if (fs.existsSync(path.join(src, '.claude/hooks/worktree-enforce.sh'))) paths.push(path.join(src, 'scripts'));
  }
  // Git can replace a final symlink, but normalizes dir/, dir/. and
  // dir/child/.. to dir/ before looking it up. Restore that slash for lstat.
  const dest = /\/(?:\.{1,2})?$/.test(positionals.at(-1)) ? last + '/' : last;
  if (op === 'mv' && isDirectory(dest)) {
    for (const src of sources) paths.push(path.join(last, path.basename(src)));
  }
  return paths.some(name => /[\r\n]/.test(name)) ? [] : paths;
}

try {
  for (const name of targets(fs.readFileSync(0, 'utf8'))) process.stdout.write(name + '\n');
} catch {
  // Unsupported option or inaccessible directory. Never print the command.
}
