#!/usr/bin/env node
/**
 * Design-token drift guard.
 *
 * Enforces memory/design-system.md:
 *   - Borders must use design tokens (border-white/N, border-border), never Tailwind gray/slate/zinc.
 *   - Dark surfaces must use bg-surface / bg-surface-raised / bg-surface-overlay / bg-surface-elevated,
 *     never bg-zinc-*, bg-slate-*, bg-gray-700/800/900/950.
 *   - Text neutrals use text-gray-*, never text-zinc-* or text-slate-*.
 *
 * Two previous cleanup sessions (2026-04-12: 129 zinc refs, 2026-04-13: 44 gray/slate refs) burned
 * time because nothing enforced this. Without a gate, drift reappears in ~2 weeks.
 *
 * Exemption: add `// design-lint-ok: <reason>` on the same line for legit one-offs.
 *
 * Advisory rules (`advisory: true`) print warnings and never change the exit code. New rules
 * land advisory first (CLAUDE.md section 19); flip one to blocking once its baseline is cleared.
 * BRO-8686 moved the greppable REVIEW.md rules (hardcoded hex colors) here instead of asking an
 * AI reviewer to remember them.
 */
const fs = require('fs');
const path = require('path');

const SRC_DIR = path.join(__dirname, '..', 'src');

const RULES = [
  {
    id: 'border-neutral',
    pattern: /\bborder-(gray|slate|zinc)-\d{2,3}\b/g,
    fix: 'Use border-white/5, border-white/10, or a design token (see memory/design-system.md).',
  },
  {
    id: 'bg-slate-zinc',
    pattern: /\bbg-(slate|zinc)-\d{2,3}(?:\/\d+)?\b/g,
    fix: 'Use bg-surface / bg-surface-raised / bg-surface-overlay / bg-surface-elevated, or a neutral gray-500/N alpha variant.',
  },
  {
    id: 'bg-gray-dark',
    pattern: /\bbg-gray-(700|800|900|950)(?:\/\d+)?\b/g,
    fix: 'Dark surfaces must use bg-surface / bg-surface-raised / bg-surface-overlay / bg-surface-elevated.',
  },
  {
    id: 'text-slate-zinc',
    pattern: /\btext-(slate|zinc)-\d{2,3}\b/g,
    fix: 'Use text-gray-* (typography neutrals are not migrated yet) or a semantic token.',
  },
  {
    id: 'other-slate-zinc',
    // Catches the same drift on ring/divide/outline/from/to/via/decoration/caret/
    // accent/shadow/fill/stroke prefixes. Gray is NOT banned here (placeholder-gray-*
    // is widely used for legit typography).
    pattern: /\b(ring|divide|outline|from|to|via|decoration|caret|accent|shadow|fill|stroke|placeholder)-(slate|zinc)-\d{2,3}\b/g,
    fix: 'Use a design-system token. Same neutrals ban applies to ring/divide/outline/gradient/shadow prefixes.',
  },
  {
    id: 'theater-masks-emoji',
    // Owner rule, Dec 10 2026: never the theater masks emoji anywhere on the site. Newsletters
    // have the same ban in scripts/newsletter/copy-bans.mjs. src/ was at zero when this landed.
    pattern: /\u{1F3AD}|&#x1F3AD;|&#127917;|\\u\{1F3AD\}|\\uD83C\\uDFAD/giu,
    fix: 'Remove the theater masks emoji. For a missing poster use the shared placeholder from src/components/show-cards.',
  },
  {
    id: 'arbitrary-hex',
    advisory: true,
    // Tailwind arbitrary hex values such as bg-[#1a1a2e] or text-[#FFD700]. Brand colors belong in
    // src/config/branding.ts, surfaces in the bg-surface-* tokens, score colors in score-buckets.ts.
    pattern: /\b(bg|text|border|ring|from|to|via|fill|stroke|divide|outline|shadow|decoration|placeholder)-\[#[0-9a-fA-F]{3,8}\]/g,
    fix: 'Use a design token, a score-buckets.ts color, or a src/config/branding.ts value instead of a hardcoded hex.',
  },
  {
    id: 'clamped-link',
    wholeFile: true,
    // On phones globals.css gives every <a> a 44px minimum height. A link that is itself
    // line-clamped keeps its text at the top of that box, so a one-line title sits high in
    // its row (owner screenshot of /collections/best-of-2026, 2026-12-11). Put line-clamp on
    // an inner <span> and center it (flex items-center) on the link.
    // Matched against the whole file: an opening <Link>/<a> tag may span lines and carry
    // attributes like onClick={() => ...} before className (ship-check review).
    pattern: /<(?:Link|a)\b(?:[^>"'`{}]|"[^"]*"|'[^']*'|`[^`]*`|\{(?:[^{}]|\{[^{}]*\})*\})*?\bclassName=(?:"[^"]*?|'[^']*?|\{(?:[^{}]|\{[^{}]*\})*?)\bline-clamp-\d/g,
    fix: 'Move line-clamp-N to an inner <span>, and give the link "flex items-center" so the text centres in its 44px phone tap box.',
  },
];

// Files that define the palette itself.
const ADVISORY_SKIP = new Set(['src/config/branding.ts', 'src/config/score-buckets.ts']);

// Exemption format: `// design-lint-ok[rule-id,rule-id]: reason text`
// - rule ids in brackets are required; an exemption without them is ignored
// - reason after the colon must be non-empty
// - only the listed rules are skipped; other violations on the same line still fire
// This closes the "generic exempt comment silently skips every rule" loophole.
const EXEMPT_RE = /\/\/\s*design-lint-ok\[([a-z0-9,\-\s]+)\]:\s*\S/i;
const EXT_RE = /\.(ts|tsx|js|jsx|css|mdx)$/;

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (EXT_RE.test(entry.name)) out.push(full);
  }
  return out;
}

function parseExemption(line) {
  const m = EXEMPT_RE.exec(line);
  if (!m) return null;
  return new Set(m[1].split(',').map((s) => s.trim()).filter(Boolean));
}

function lintFile(file) {
  const violations = [];
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  for (const rule of RULES.filter((r) => r.wholeFile)) {
    rule.pattern.lastIndex = 0;
    let m;
    while ((m = rule.pattern.exec(text)) !== null) {
      const lineNo = text.slice(0, m.index).split('\n').length;
      const exempt = parseExemption(lines[lineNo - 1]);
      if (exempt && exempt.has(rule.id)) continue;
      violations.push({ file, lineNo, match: m[0].replace(/\s+/g, ' ').slice(0, 120), rule });
    }
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const exempt = parseExemption(line);
    for (const rule of RULES) {
      if (rule.wholeFile) continue;
      if (exempt && exempt.has(rule.id)) continue;
      if (rule.advisory && ADVISORY_SKIP.has(path.relative(path.join(SRC_DIR, '..'), file).split(path.sep).join('/'))) continue;
      rule.pattern.lastIndex = 0;
      let m;
      while ((m = rule.pattern.exec(line)) !== null) {
        violations.push({ file, lineNo: i + 1, match: m[0], rule });
      }
    }
  }
  return violations;
}

function report(list, stream) {
  const byRule = new Map();
  for (const v of list) {
    if (!byRule.has(v.rule.id)) byRule.set(v.rule.id, []);
    byRule.get(v.rule.id).push(v);
  }
  for (const [id, vs] of byRule) {
    const rule = RULES.find((r) => r.id === id);
    stream(`[${id}] ${rule.fix}`);
    for (const v of vs) stream(`  ${path.relative(process.cwd(), v.file)}:${v.lineNo}  ${v.match}`);
    stream('');
  }
}

function main() {
  if (!fs.existsSync(SRC_DIR)) {
    console.error(`Source directory not found: ${SRC_DIR}`);
    process.exit(2);
  }
  const files = walk(SRC_DIR);
  const all = [];
  for (const f of files) all.push(...lintFile(f));
  const blocking = all.filter((v) => !v.rule.advisory);
  const advisory = all.filter((v) => v.rule.advisory);

  if (advisory.length > 0) {
    console.log(`Design-token advisory warnings (do not fail the build): ${advisory.length}`);
    if (process.argv.includes('--verbose')) report(advisory, console.log);
    else console.log('  Run with --verbose to list them.');
  }

  if (blocking.length === 0) {
    console.log(`Design-token lint clean — scanned ${files.length} files under src/.`);
    return;
  }

  console.error(`Design-token drift detected — ${blocking.length} violation(s) across ${files.length} files.\n`);
  report(blocking, console.error);
  console.error('Fix violations or add `// design-lint-ok[<rule-id>]: <reason>` to the offending line.');
  console.error('Rule ids: ' + RULES.filter((r) => !r.advisory).map((r) => r.id).join(', '));
  console.error('See memory/design-system.md for the canonical token list.');
  process.exit(1);
}

if (require.main === module) main();

module.exports = { RULES, lintFile };
