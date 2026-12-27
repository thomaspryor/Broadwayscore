// copy-bans: owner copy rules every newsletter render is checked against (BRO-9282).
//
// - HARD: the theater masks emoji, banned everywhere (owner, Dec 2026). The
//   no-image thumbnail placeholder rendered it in a Coming Up row on the
//   2026-12-07 West End draft.
// - SOFT: em dashes in text a reader sees, alt/title attributes included (alt
//   shows when images are blocked). Badge alt text read "68 — Worth Seeing" on
//   every card. Soft, because show titles ("Sankai Juku: TOTEM—Void and
//   Height"), critics' quotes and AI blurbs can carry one the generator does
//   not control, and a blocked Saturday draft is worse than a flagged line.
//   Soft notes land in the draft banner the owner and the Sunday review read.
//
// CSS, <head>, HTML comments and the pre-send banner itself are ignored.
// Entities (&mdash; &#8212; &#x1F3AD; ...) are decoded first.
//
// Pure: no I/O (CLAUDE.md §15). Tests: copy-bans.test.mjs.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { stripPreSendBanner } = require('../lib/pre-send-banner.js');

export const MASKS = '\u{1F3AD}';
const EM = '—';
const NAMED = { mdash: EM, ldquo: '“', rdquo: '”', quot: '"', amp: '&', lt: '<', gt: '>', nbsp: ' ', rsquo: '’', lsquo: '‘' };

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const cp = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try { return String.fromCodePoint(cp); } catch { return m; }
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function shownHtml(html) {
  return stripPreSendBanner(String(html || '')).html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ');
}

const INLINE = /<\/?(a|span|strong|em|b|i|u|small|sup|sub|font)\b[^>]*>/gi;

/**
 * @param {string} html rendered newsletter HTML
 * @returns {{hard: string[], soft: string[]}}
 */
export function findCopyBanViolations(html) {
  const hard = [];
  const soft = [];
  const shown = shownHtml(html);
  // Inline tags vanish; block tags become a NUL, so two cells never read as
  // one sentence and a lone "—" placeholder cell is not prose.
  const text = decodeEntities(shown.replace(INLINE, '').replace(/<[^>]+>/g, '\0'));
  const flatAt = (i) => text.slice(Math.max(0, i - 50), i + 30).replace(/[\0\s]+/g, ' ').trim();

  const attrs = [...shown.matchAll(/\b(alt|title)="([^"]*)"/gi)].map(m => [m[1], decodeEntities(m[2])]);
  const mi = text.indexOf(MASKS);
  if (mi !== -1) hard.push(`Theater masks emoji in the email (owner ban): "${flatAt(mi)}"`);
  for (const [name, v] of attrs) if (v.includes(MASKS)) hard.push(`Theater masks emoji in ${name} text (owner ban): "${v}"`);

  for (const [name, v] of attrs) if (v.includes(EM)) soft.push(`Em dash in ${name} text: "${v}"`);
  for (const m of text.matchAll(/[^\s\0] ?— ?[^\s\0]/g)) {
    const at = m.index + m[0].indexOf(EM);
    const seg = text.slice(text.lastIndexOf('\0', at) + 1, at);
    const quoted = seg.lastIndexOf('“') > seg.lastIndexOf('”') || (seg.split('"').length - 1) % 2 === 1;
    soft.push(quoted ? `Em dash inside a quote (left as written): "${flatAt(at)}"` : `Em dash in email text: "${flatAt(at)}"`);
  }
  return { hard, soft };
}

/**
 * Shows that render the blank no-picture tile (generate.mjs noImageTile marks
 * them with data-no-image). BRO-9285: the Sunday review only checked featured
 * openings for pictures, so a Coming Up row with no picture went unnoticed.
 * @param {string} html
 * @returns {string[]} distinct show titles, in order of appearance
 */
export function findBlankImageTiles(html) {
  const out = [];
  const re = /data-no-image="([^"]*)"/g;
  const shown = stripPreSendBanner(String(html || '')).html; // never re-read our own banner
  let m;
  while ((m = re.exec(shown))) {
    const name = decodeEntities(m[1]).trim() || '(untitled show)';
    if (!out.includes(name)) out.push(name);
  }
  return out;
}
