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
 * lifts a card above its siblings while it holds an open popover. This audit
 * makes sure every absolutely positioned dropdown carries `data-popover`, so
 * the lift applies wherever the menu ends up (inside a card today or later).
 *
 * A dropdown here = an element whose className has `absolute` plus
 * `top-full`/`bottom-full`, or `absolute` + a z-index + `mt-N` (menu below its
 * trigger). The `data-popover` attribute must be in the same opening tag.
 * Exempt one element with a `popover-ok: <reason>` comment on the line above.
 *
 * Usage: node scripts/audit-trapped-popovers.js    (exit 1 on a finding)
 *        node scripts/audit-trapped-popovers.js --self-test
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');

const CLASS_LINE = /className=.*\babsolute\b/;
const DROPDOWN = /\b(?:top-full|bottom-full)\b|\bz-(?:\d|\[).*\bmt-\d|\bmt-\d.*\bz-(?:\d|\[)/;

function findings(rel, text) {
  const lines = text.split('\n');
  const out = [];
  lines.forEach((line, i) => {
    if (!CLASS_LINE.test(line) || !DROPDOWN.test(line)) return;
    // The opening tag: walk back to the line holding `<Tag`, forward to its `>`.
    let start = i;
    while (start > 0 && start > i - 8 && !/<[A-Za-z]/.test(lines[start])) start--;
    let end = i;
    while (end < lines.length - 1 && end < i + 4 && !/>\s*$|\/>|>\{?$/.test(lines[end])) end++;
    const tag = lines.slice(start, end + 1).join('\n');
    if (/\bdata-popover\b/.test(tag)) return;
    if (/popover-ok:/.test(lines[start - 1] || '') || /popover-ok:/.test(tag)) return;
    out.push(`${rel}:${i + 1}`);
  });
  return out;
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
    ['<div data-popover className="absolute right-0 top-full mt-1 z-50">', 0],
    ['<span\n  ref={r}\n  data-popover\n  className={`absolute ${a ? \'bottom-full\' : \'top-full\'}`}\n>', 0],
    ['{/* popover-ok: header only */}\n<div className="absolute top-full">', 0],
    ['<span className="absolute top-1 right-1 z-10">', 0],
  ];
  const bad = cases.filter(([t, n]) => findings('t.tsx', t).length !== n);
  console.log(bad.length ? `self-test: FAIL ${JSON.stringify(bad)}` : `self-test: PASS (${cases.length} cases)`);
  process.exit(bad.length ? 1 : 0);
}

const files = walk(SRC);
const hits = files.flatMap((p) => findings(path.relative(ROOT, p).split(path.sep).join('/'), fs.readFileSync(p, 'utf8')));
if (hits.length) {
  console.error(`audit-trapped-popovers: ${hits.length} dropdown(s) without data-popover.`);
  console.error('Inside a .card (contain: layout) they paint UNDER the next card. Add data-popover to the menu element');
  console.error('(globals.css lifts a card holding one), or exempt with a `popover-ok: <reason>` comment.');
  for (const h of hits) console.error(`  ${h}`);
  process.exit(1);
}
console.log(`audit-trapped-popovers: OK (${files.length} files)`);
