'use strict';
/**
 * owner-plain-email.js — every email sent to the owner looks like a plain
 * text email (owner, 2026-12-14: "The owner emails should be plain text
 * emails that just look like plain text emails").
 *
 * plainOwnerHtml(html) keeps the words, the links and bold, and drops the
 * design: no colors, backgrounds, boxes, buttons, badges, posters or layout
 * tables. A table becomes one line per row ("cell · cell"), a button becomes
 * a plain link on its own line, a heading becomes a bold line. Images are
 * dropped except inline attachments (src="cid:..."): the traffic charts and
 * the Reddit post screenshots, which carry the point (owner chose to keep
 * those, BRO-9344). Text color is left to the mail app, so it reads right in
 * light and dark mode.
 *
 * No npm packages (mini-dom.js): owner emails go out from workflows that
 * never run npm ci (the morning digest, every sendEmailAlert caller).
 *
 * Applied at the send boundary (sendEmailAlert, sendOwnerEmail,
 * owner-email-thread and the direct owner senders), so builders and their
 * tests are untouched. A preview of a reader email sent to the owner (a
 * "[Preview]" or "[DRAFT]" copy) must NOT go through this: it shows the real
 * design on purpose. Guard: scripts/lib/owner-plain-email.test.mjs.
 */

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MARK = 'data-owner-plain';

function isPlain(html) {
  return typeof html === 'string' && html.includes(MARK);
}

// Never let the plain-text pass stop an email: on any failure the original
// (designed) HTML goes out instead, and the failure is logged.
function plainOwnerHtml(html) {
  if (typeof html !== 'string' || !html.trim() || isPlain(html)) return html;
  try {
    return transform(html);
  } catch (e) {
    console.warn(`owner-plain-email: sent designed HTML, transform failed: ${e && e.message}`);
    return html;
  }
}

const cp = (n) => (Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\uFFFD');
// Non-breaking before the dot, so a wrapped line never starts with "· 45".
const SEP = '\u00a0· ';
const escText = (t) => t.replace(/&(?!(?:[a-z][a-z0-9]*|#\d+|#x[0-9a-f]+);)/gi, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function transform(html) {
  const D = require('./mini-dom.js');
  const root = D.parse(html);
  const clean = (t) => t
    .replace(/&#(\d+);/g, (_, d) => cp(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16)))
    .replace(/&nbsp;| /gi, ' ').trim();
  const text = (n) => clean(D.textOf(n));
  const style = (n) => (n.attrs.style || '').toLowerCase();
  const live = (n) => D.isAttached(n, root);

  for (const n of D.byTag(root, ['style', 'link', 'script', 'title', 'meta', 'head'])) D.remove(n);
  // Pictures go, but what they said stays: a score badge becomes its alt text
  // ("83, Critical Gold"), a linked screenshot becomes an "Open image" link.
  // Alt text the nearby words already say (a poster's show title) is dropped.
  const textNear = (n) => {
    for (let a = n.parent; a && a.name !== '#root'; a = a.parent) {
      const t = text(a);
      if (t) return t;
      if (['tr', 'table', 'body'].includes(a.name)) break;
    }
    return '';
  };
  const hrefs = new Set(D.byTag(root, ['a']).filter((a) => text(a)).map((a) => a.attrs.href));
  for (const n of D.byTag(root, ['img'])) {
    if (/^cid:/i.test(n.attrs.src || '')) continue;
    const alt = clean(n.attrs.alt || '');
    let a = n.parent;
    while (a && a.name !== 'a' && a.name !== '#root') a = a.parent;
    const near = textNear(n);
    if (a && a.name === 'a' && !text(a)) {
      if (hrefs.has(a.attrs.href)) { D.remove(a); continue; } // the same link is already there in words
      D.replaceWithHtml(n, escText(alt && !near.includes(alt) ? alt : 'Open image'));
    } else if (alt && !near.includes(alt)) {
      D.replaceWithHtml(n, `<span>${escText(alt)}</span>`);
    } else D.remove(n);
  }

  // Text laid out with white-space:pre (a reader's own message) keeps its
  // line breaks once the style is gone.
  for (const n of D.all(root, (x) => /white-space\s*:\s*pre/.test(style(x)))) {
    for (const t of D.all(n, () => true).concat([n])) {
      for (const c of [...t.children]) {
        if (c.type === 'text' && c.data.includes('\n')) D.replaceWithHtml(c, c.data.replace(/\r?\n/g, '<br>'));
      }
    }
  }

  // A colored dot that stood for a status ("●" in orange) means nothing in
  // black; the words next to it already say the status.
  for (const n of D.byTag(root, ['span', 'div', 'b', 'strong'])) {
    if (/^[●•◉○◦⬤]$/.test(text(n)) && /color\s*:/.test(style(n))) D.remove(n);
  }

  // Inside a tile (a cell of a row of cells, or a side-by-side box) the lines
  // stay together; the tile as a whole gets the gap.
  const inTile = (n) => {
    for (let a = n.parent; a && a.name !== '#root'; a = a.parent) {
      if ((a.name === 'td' || a.name === 'th') && a.parent && a.parent.children.filter((c) => c.type === 'tag' && (c.name === 'td' || c.name === 'th')).length >= 2) return true;
      if (/display\s*:\s*inline-block|float\s*:/.test(style(a))) return true;
    }
    return false;
  };

  // A block that had its own margin or padding (a paragraph written as a div)
  // keeps a gap after it, so lines don't run together.
  for (const n of D.byTag(root, ['div'])) {
    const blocks = n.children.some((c) => c.type === 'tag' && ['div', 'p', 'table', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4'].includes(c.name));
    if (!blocks && !inTile(n) && /(margin|padding)[\w-]*\s*:[^;]*[1-9]/.test(style(n)) && text(n)) n.attrs['data-gap'] = '1';
  }

  // Buttons: an <a> styled as a box becomes a plain link on its own line, so
  // two buttons side by side don't run together ("ApprovedRejected").
  for (const n of D.byTag(root, ['a'])) {
    const st = style(n);
    if (/padding\s*:/.test(st) && /(background|border)[\w-]*\s*:/.test(st)) {
      // A button followed by its own explanation ("Chat with Claude (opens a
      // chat)") stays on that line as a plain link.
      let nx = D.nextSibling(n);
      while (nx && nx.type === 'text' && !nx.data.trim()) nx = D.nextSibling(nx);
      const inlineNext = nx && (nx.type === 'text' || (['span', 'b', 'strong', 'em', 'i', 'small'].includes(nx.name) && text(nx)));
      if (inlineNext) continue;
      D.replaceWithHtml(n, `<div data-btn="1"><a href="${(n.attrs.href || '').replace(/"/g, '&quot;')}">${D.innerHTML(n)}</a></div>`);
    }
  }
  // A run of buttons ends with a gap before the text that follows. The
  // button's own box (now empty) may sit between, so look past whitespace.
  const nextTag = (n) => { let x = D.nextSibling(n); while (x && x.type === 'text' && !x.data.trim()) x = D.nextSibling(x); return x; };
  for (const n of D.all(root, (x) => 'data-btn' in x.attrs)) {
    const nx = nextTag(n);
    if (!(nx && nx.type === 'tag' && 'data-btn' in nx.attrs)) n.attrs['data-gap'] = '1';
    else n.attrs['data-btn-gap'] = '1'; // a little room between stacked links for a thumb
    delete n.attrs['data-btn'];
  }

  // Bold and headings survive as <b>; everything else styled loses its look.
  for (const n of D.all(root, (x) => 'style' in x.attrs)) {
    if (!live(n)) continue;
    const bold = /font-weight\s*:\s*(bold|[6-9]00)/.test(style(n));
    if (bold && n.name !== 'a' && text(n) && !D.byTag(n, ['table']).length) D.setInnerHtml(n, `<b>${D.innerHTML(n)}</b>`);
  }
  for (const n of D.byTag(root, ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])) {
    if (live(n)) D.replaceWithHtml(n, `<p><b>${D.innerHTML(n)}</b></p>`);
  }

  // Boxes laid out side by side with CSS (stat cards) get a gap after each.
  for (const n of D.all(root, (x) => 'style' in x.attrs)) {
    const kids = n.children.filter((c) => c.type === 'tag' && (c.name === 'div' || c.name === 'p'));
    if (/display\s*:\s*inline-block|float\s*:/.test(style(n)) && kids.length >= 2) n.attrs['data-gap'] = '1';
  }

  // Side-by-side boxes lose their layout, so neighbouring words would run
  // together ("Off-Broadway14 shows"): keep a space between inline elements.
  for (const n of D.byTag(root, ['span', 'b', 'strong', 'em', 'i', 'a', 'div'])) {
    const next = D.nextSibling(n);
    if (next && next.type === 'tag') D.after(n, ' ');
    // Text then an element pushed away by a margin or float ("NYC<span margin-left>Broadway").
    const prev = D.prevSibling(n);
    let pw = prev;
    while (pw && pw.type === 'text' && !pw.data.trim()) pw = D.prevSibling(pw);
    if (/float\s*:/.test(style(n)) && pw && text(pw)) D.before(n, SEP);
    else if (prev && prev.type === 'text' && /\S$/.test(prev.data) && /margin-left|padding-left/.test(style(n))) D.before(n, ' ');
  }

  // Tables, innermost first. A row of short cells becomes one line
  // ("cell · cell"); a row of boxes (stat cards, cards of several lines)
  // becomes one short paragraph per box.
  const cellText = (h) => clean(D.textOf(D.parse(h)));
  for (let guard = 0; guard < 500; guard++) {
    const t = D.byTag(root, ['table']).find((x) => !D.byTag(x, ['table']).length);
    if (!t) break;
    const rows = [];
    for (const tr of D.byTag(t, ['tr'])) {
      const cells = tr.children.filter((c) => c.type === 'tag' && (c.name === 'td' || c.name === 'th'))
        .map((c) => D.innerHTML(c).trim())
        .filter((h) => cellText(h) || /<img/i.test(h));
      if (!cells.length) continue;
      const multi = cells.filter((h) => /<(div|p|br|ul|ol)\b/i.test(h));
      if (cells.length > 1 && multi.length >= 2) {
        // Several boxes side by side (stat cards): one short paragraph each.
        for (const h of cells) rows.push(`<div data-gap="1">${h}</div>`);
      } else if (cells.length > 1 && multi.length === 1) {
        // One box plus short cells (a score, a status): the short ones join
        // the box's first line ("Show · Off-Broadway · 83").
        const box = D.parse(`<div>${multi[0]}</div>`).children[0];
        const first = D.byTag(box, ['div', 'p'])[0];
        const extra = cells.filter((h) => h !== multi[0]).join(SEP);
        if (first) D.setInnerHtml(first, `${D.innerHTML(first)}${SEP}${extra}`);
        else D.setInnerHtml(box, `${extra}${SEP}${D.innerHTML(box)}`);
        rows.push(`<div data-gap="1">${D.innerHTML(box)}</div>`);
      } else rows.push(`<div>${cells.join(SEP)}</div>`);
    }
    D.replaceWithHtml(t, rows.join(''));
  }

  // Drop empty boxes left behind (spacers, color bars), deepest first.
  for (const n of D.byTag(root, ['div', 'span', 'p', 'center']).reverse()) {
    if (!text(n) && !D.byTag(n, ['img', 'a', 'br', 'hr']).length) D.remove(n);
  }

  const DROP = ['style', 'class', 'id', 'bgcolor', 'background', 'width', 'height', 'align', 'valign', 'border', 'cellpadding', 'cellspacing', 'role', 'color', 'face', 'size'];
  for (const n of D.all(root)) {
    const gap = 'data-gap' in n.attrs;
    const btnGap = 'data-btn-gap' in n.attrs;
    delete n.attrs['data-btn-gap'];
    for (const a of DROP) delete n.attrs[a];
    delete n.attrs['data-gap'];
    if (n.name === 'img') n.attrs.style = 'max-width:100%;height:auto;';
    else if (n.name === 'p' || (n.name === 'div' && gap)) n.attrs.style = 'margin:0 0 12px;';
    else if (n.name === 'div' && btnGap) n.attrs.style = 'margin:0 0 8px;';
    else if (n.name === 'ul' || n.name === 'ol') n.attrs.style = 'margin:0 0 12px;padding-left:20px;';
  }

  const bodyEl = D.byTag(root, ['body'])[0];
  const body = D.innerHTML(bodyEl || D.byTag(root, ['html'])[0] || root);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>`
    + `<body ${MARK}="1"><div style="font-family:${FONT};font-size:15px;line-height:1.5;overflow-wrap:anywhere;">${body.trim()}</div></body></html>`;
}

/** Same for a Resend payload: returns a copy with html made plain. */
function plainOwnerPayload(payload) {
  if (!payload || typeof payload.html !== 'string') return payload;
  return { ...payload, html: plainOwnerHtml(payload.html) };
}

module.exports = { plainOwnerHtml, plainOwnerPayload, isPlain, MARK };

// CLI for workflows that build an owner email in shell:
//   node scripts/lib/owner-plain-email.js <in.html> [out.html]   (in place when out is omitted)
if (require.main === module) {
  const fs = require('fs');
  const [inPath, outPath] = process.argv.slice(2);
  if (!inPath) { console.error('usage: owner-plain-email.js <in.html> [out.html]'); process.exit(2); }
  fs.writeFileSync(outPath || inPath, plainOwnerHtml(fs.readFileSync(inPath, 'utf8')));
}
