#!/usr/bin/env node
/**
 * audit-trapped-popovers.js (BRO-9113)
 *
 * The design system's `.card` sets `contain: layout style`, which makes every
 * card its own stacking context. A dropdown inside a card paints UNDER the
 * next card on the page whatever its z-index: the show page's "Add to list"
 * menu opened behind the Critic Scorecard this way.
 *
 * The fix is one CSS rule (src/app/globals.css): `.card:has([data-popover])`
 * (plus every class that copies .card's containment) lifts a card above its
 * siblings while it holds an open popover. This audit checks both halves:
 *   1. every absolutely positioned dropdown carries `data-popover` in its
 *      opening tag (wherever it renders, a card may wrap it later);
 *   2. every globals.css class with `contain:` or `@apply card...` has a
 *      `<class>:has([data-popover])` rule, so the attribute still does
 *      something.
 *
 * A dropdown = an opening tag whose class text (className=, cn(, clsx(),
 * possibly spread over several lines) has `absolute` plus `top-full` /
 * `bottom-full`, or `absolute` + a z-index + `mt-N` (menu below its trigger).
 * Exempt one element with `popover-ok: <reason>` in or just above the tag.
 *
 * Usage: node scripts/audit-trapped-popovers.js    (exit 1 on a finding)
 *        node scripts/audit-trapped-popovers.js --self-test
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const GLOBALS = path.join(SRC, 'app', 'globals.css');

const CLASS_ATTR = /className=|\bcn\(|\bclsx\(/;
const DROPDOWN = /\b(?:top-full|bottom-full)\b|\bz-(?:\d|\[)[\s\S]*\bmt-\d|\bmt-\d[\s\S]*\bz-(?:\d|\[)/;
const TAG_START = /^\s*(?:\{?\s*[\w.&|?(!\s]*)?<[A-Za-z][\w.]*(?:\s|$|>)/;

// Opening-tag text around line i: back to the line that opens `<Tag`, forward to its `>`.
function tagAround(lines, i) {
  let start = i;
  while (start > 0 && start > i - 12 && !TAG_START.test(lines[start])) start--;
  let end = i;
  while (end < lines.length - 1 && end < i + 8 && !/(?:^|[^=])>\s*(?:\{.*)?$|\/>/.test(lines[end])) end++;
  return { start, end, text: lines.slice(start, end + 1).join('\n') };
}

function findings(rel, text) {
  const lines = text.split('\n');
  const out = [];
  const seen = new Set();
  lines.forEach((line, i) => {
    // `absolute` inside a class string (quote or backtick before it), not comment prose.
    if (!/["'`][^"'`]*\babsolute\b/.test(line) || /^\s*(\/\/|\*|\{\/\*)/.test(line)) return;
    const tag = tagAround(lines, i);
    if (seen.has(tag.start)) return;
    if (!CLASS_ATTR.test(tag.text) || !DROPDOWN.test(tag.text)) return;
    seen.add(tag.start);
    if (/\bdata-popover\b/.test(tag.text)) return;
    if (/popover-ok:/.test(tag.text) || /popover-ok:/.test(lines[tag.start - 1] || '')) return;
    out.push(`${rel}:${i + 1}`);
  });
  return out;
}

// Every class whose rule copies .card's containment needs a :has([data-popover]) lift.
function cssFindings(css) {
  const contained = new Set();
  const ruleRe = /\.([a-z][\w-]*)\s*\{([^}]*)\}/g;
  let m;
  while ((m = ruleRe.exec(css))) {
    if (/\bcontain\s*:|@apply\s+card(?:-[\w-]+)?\b/.test(m[2])) contained.add(m[1]);
  }
  return [...contained].filter((c) => !new RegExp(`\\.${c}:has\\(\\[data-popover\\]\\)`).test(css))
    .map((c) => `src/app/globals.css: .${c} copies .card's containment but has no .${c}:has([data-popover]) lift`);
}

function walk(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, acc);
    else if (/\.(tsx|jsx)$/.test(e.name)) acc.push(p);
  }
  return acc;
}

if (process.argv.includes('--self-test')) {
  const cases = [
    ['<div className="absolute right-0 top-full mt-1 z-50">', 1],
    ["<span className={`absolute ${above ? 'bottom-full' : 'top-full'} z-30`}>", 1],
    ['<ul role="listbox" className="absolute z-20 left-0 right-0 mt-1 rounded-xl">', 1],
    ['<div\n  className={cn(\n    "absolute right-0",\n    "top-full mt-1 z-50",\n  )}\n>', 1],
    ['<div\n  icon={<Icon />}\n  className="absolute top-full"\n>', 1],
    ['<div data-popover className="absolute right-0 top-full mt-1 z-50">', 0],
    ['<span\n  ref={r}\n  data-popover\n  className={`absolute ${a ? \'bottom-full\' : \'top-full\'}`}\n>', 0],
    ['{/* popover-ok: header only */}\n<div className="absolute top-full">', 0],
    ['<span className="absolute top-1 right-1 z-10">', 0],
    ['<p className="mt-0.5">x</p>\n{/* Mobile keeps icons\n   the absolute corner collided */}\n<div className="relative z-[1]">', 0],
  ];
  const css = [
    ['.card { contain: layout style; }\n.card:has([data-popover]) { z-index: 30 }', 0],
    ['.card { contain: layout style; }\n.card-x { @apply card; }\n.card:has([data-popover]) { z-index: 30 }', 1],
    ['.card { contain: layout style; }', 1],
  ];
  const bad = cases.filter(([t, n]) => findings('t.tsx', t).length !== n).map(([t]) => t)
    .concat(css.filter(([t, n]) => cssFindings(t).length !== n).map(([t]) => t));
  console.log(bad.length ? `self-test: FAIL ${JSON.stringify(bad)}` : `self-test: PASS (${cases.length + css.length} cases)`);
  process.exit(bad.length ? 1 : 0);
}

const files = walk(SRC);
const hits = files.flatMap((p) => findings(path.relative(ROOT, p).split(path.sep).join('/'), fs.readFileSync(p, 'utf8')))
  .concat(cssFindings(fs.readFileSync(GLOBALS, 'utf8')));
if (hits.length) {
  console.error(`audit-trapped-popovers: ${hits.length} finding(s).`);
  console.error('A dropdown inside a .card (contain: layout) paints UNDER the next card unless it carries data-popover');
  console.error('and globals.css lifts the card. Add data-popover, or exempt with a `popover-ok: <reason>` comment.');
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}
console.log(`audit-trapped-popovers: OK (${files.length} files + globals.css)`);
