// A show with no poster gets the words "Image coming soon" (PosterPlaceholder),
// never an icon or emoji (owner, Dec 2026, BRO-9175). Before this guard each page
// hand-rolled its own placeholder box: ~47 copies of an icon tile, two of them
// with their own "Images soon" text only for previews.
//
// Two places a poster placeholder lives, both scanned across src/:
//   1. the `fallback=` prop of <ShowImage> (rendered when every source fails);
//   2. the else branch of a `{poster ? (<img .../>) : (...)}` ternary.
// Both must use <PosterPlaceholder>; neither may hold an icon (TicketGlyph, <svg>)
// or an emoji.
//
// Usage: node --test tests/unit/poster-placeholder.test.mjs
//        POSTER_GUARD_REF=<git-ref> node --test ...   (scan that commit's tree instead)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

// ShowImage uses whose fallback is not a show poster. Say why.
const FALLBACK_ALLOW = {
  'src/components/VideoReviewsShelf.tsx': 'video thumbnail, not a show poster: a blank frame is right',
};

// Image ternaries whose else branch is not a show poster. Say why.
const ELSE_ALLOW = {
  'src/components/VideoReviewsShelf.tsx': 'video thumbnail, not a show poster: a blank frame is right',
  'src/components/best-of/bestOfOgImage.tsx': 'Satori OG image: no CSS classes or container queries, and words would be unreadable in its 64px thumb',
};
// People and outlets fall back to their initials or logo colour: that is an avatar, not a poster.
const AVATAR = /getInitials\(|logoColor|rounded-full/;

const REF = process.env.POSTER_GUARD_REF;
function listFiles() {
  if (REF) {
    return execFileSync('git', ['ls-tree', '-r', '--name-only', REF, 'src'], { encoding: 'utf8' })
      .split('\n').filter((f) => /\.(tsx|jsx)$/.test(f));
  }
  const out = [];
  (function walk(dir) {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(tsx|jsx)$/.test(name)) out.push(p);
    }
  })('src');
  return out;
}
const read = (f) => (REF ? execFileSync('git', ['show', `${REF}:${f}`], { encoding: 'utf8', maxBuffer: 1 << 26 }) : readFileSync(f, 'utf8'));

const ICON = /<TicketGlyph\b|<svg\b|\p{Extended_Pictographic}/u;
const lineOf = (text, i) => text.slice(0, i).split('\n').length;

/** Index just past the bracket that closes the one at `open` (handles nesting and quoted strings). */
function matchClose(text, open) {
  const pairs = { '{': '}', '(': ')' };
  const stack = [pairs[text[open]]];
  let quote = null;
  for (let i = open + 1; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    // A quote opens a string only where code can start one: an apostrophe in
    // JSX text ("Don't") follows a letter and must not swallow the rest.
    if ((c === '"' || c === "'" || c === '`') && !/[A-Za-z0-9]/.test(text[i - 1] || '')) quote = c;
    else if (c === '{' || c === '(') stack.push(pairs[c]);
    else if (c === '}' || c === ')') {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i + 1;
    }
  }
  return -1;
}

/** The fallback={...} expression of each <ShowImage> element in a file. */
export function showImageFallbacks(text) {
  const found = [];
  const re = /<ShowImage\b/g;
  let m;
  while ((m = re.exec(text))) {
    // Walk the element's attributes at brace depth 0 until its tag closes.
    let i = m.index + m[0].length;
    while (i < text.length) {
      if (text.startsWith('fallback={', i)) {
        const end = matchClose(text, i + 'fallback='.length);
        if (end < 0) break;
        found.push({ line: lineOf(text, i), body: text.slice(i, end) });
        i = end;
        continue;
      }
      if (text[i] === '{') { const end = matchClose(text, i); if (end < 0) break; i = end; continue; }
      if (text[i] === '"' || text[i] === "'") { const end = text.indexOf(text[i], i + 1); if (end < 0) break; i = end + 1; continue; }
      if (text.startsWith('/>', i) || text[i] === '>') break;
      i++;
    }
  }
  return found;
}

/** The else branch of each `cond ? ( <img|ShowImage ... ) : ( ... )` ternary in a file. */
export function imageElseBranches(text) {
  const found = [];
  const re = /\?\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(text, open);
    if (close < 0) continue;
    const yes = text.slice(open, close);
    // The true branch must be just an image (an <img> or <ShowImage>, maybe behind a comment).
    if (!/^\(\s*(?:\/\/[^\n]*\n\s*|\{\/\*[\s\S]*?\*\/\}\s*)*<(?:img|ShowImage|Image)\b/.test(yes)) continue;
    const rest = text.slice(close);
    const colon = rest.match(/^\s*:\s*\(/);
    if (!colon) continue;
    const elseOpen = close + colon[0].length - 1;
    const elseClose = matchClose(text, elseOpen);
    if (elseClose < 0) continue;
    found.push({ line: lineOf(text, elseOpen), body: text.slice(elseOpen, elseClose) });
  }
  return found;
}

test('every <ShowImage> fallback is PosterPlaceholder, never an icon or emoji', () => {
  const bad = [];
  let scanned = 0;
  for (const f of listFiles()) {
    const text = read(f);
    for (const fb of showImageFallbacks(text)) {
      scanned++;
      if (FALLBACK_ALLOW[f] && !ICON.test(fb.body)) continue;
      if (ICON.test(fb.body) || !fb.body.includes('<PosterPlaceholder')) bad.push(`${f}:${fb.line}`);
    }
  }
  assert.ok(scanned >= 20, `scanner found only ${scanned} ShowImage fallbacks: it is broken`);
  assert.deepEqual(bad, [], `Poster fallbacks must be <PosterPlaceholder /> ("Image coming soon"), not an icon or a hand-rolled box:\n  ${bad.join('\n  ')}`);
});

test('no-poster else branches use PosterPlaceholder, never an icon or emoji', () => {
  const bad = [];
  let scanned = 0;
  for (const f of listFiles()) {
    const text = read(f);
    for (const br of imageElseBranches(text)) {
      scanned++;
      if (ICON.test(br.body)) { bad.push(`${f}:${br.line}`); continue; }
      if (ELSE_ALLOW[f] || AVATAR.test(br.body)) continue;
      if (!br.body.includes('<PosterPlaceholder')) bad.push(`${f}:${br.line}`);
    }
  }
  assert.ok(scanned >= 20, `scanner found only ${scanned} image ternaries: it is broken`);
  assert.deepEqual(bad, [], `A missing poster shows <PosterPlaceholder /> ("Image coming soon"), not an icon:\n  ${bad.join('\n  ')}`);
});

test('scanners catch the shapes they are meant to', () => {
  const fb = showImageFallbacks('<ShowImage sources={[a]} alt="x" fallback={<div className="w-full h-full"><TicketGlyph /></div>} className="c" />');
  assert.equal(fb.length, 1);
  assert.ok(ICON.test(fb[0].body));
  const el = imageElseBranches('{poster ? (\n  <img src={poster} alt="" />\n) : (\n  <div><span>\u{1F3AD}</span></div>\n)}');
  assert.equal(el.length, 1);
  assert.ok(ICON.test(el[0].body));
  assert.equal(imageElseBranches('{open ? (<div>menu</div>) : (<svg />)}').length, 0, 'non-image ternaries are not poster boxes');
});

test('the scanner is not thrown by an apostrophe in JSX text', () => {
  const src = "x ? (<img src={a} />) : (<div>Don't<TicketGlyph /></div>)";
  const br = imageElseBranches(src);
  assert.equal(br.length, 1);
  assert.match(br[0].body, /TicketGlyph/);
});

/** `if (imgError || !imgPath) return (...)`: the early-return shape for a missing or failed image. */
export function imageEarlyReturns(text) {
  const found = [];
  const re = /if\s*\(([^)]*)\)\s*\{?\s*return\s*\(/g;
  let m;
  while ((m = re.exec(text))) {
    if (!/imgError|imageError|!\s*\w*(?:img|image|poster|thumb)\w*/i.test(m[1])) continue;
    const open = m.index + m[0].length - 1;
    const close = matchClose(text, open);
    if (close < 0) continue;
    found.push({ line: lineOf(text, open), body: text.slice(open, close) });
  }
  return found;
}

test('missing-image early returns use PosterPlaceholder, never an icon or emoji', () => {
  const bad = [];
  let scanned = 0;
  for (const f of listFiles()) {
    for (const r of imageEarlyReturns(read(f))) {
      scanned++;
      if (ICON.test(r.body)) bad.push(`${f}:${r.line}`);
    }
  }
  assert.ok(scanned >= 1, 'early-return scanner found nothing: it is broken (BeatTheCritics ShowPoster uses this shape)');
  assert.deepEqual(bad, [], `A missing poster shows <PosterPlaceholder />, not an icon:\n  ${bad.join('\n  ')}`);
  const sample = imageEarlyReturns('if (imgError || !imgPath) {\n return (<div><TicketGlyph /></div>);\n}');
  assert.equal(sample.length, 1);
  assert.ok(ICON.test(sample[0].body));
});
