// Gmail clips any email over 102 KB (BRO-9314). Most of a weekly's bytes are
// the same inline style strings repeated on every show card (the pill, card,
// poster and Critics' Take styles each appear 40-60 times). compactEmailHtml()
// hoists every style string that repeats into one short class in the <style>
// block, and drops indentation. The rendered email looks the same in every
// client that reads <style> (Gmail web/iOS/Android, Apple Mail, Outlook).
//
// Kept inline on purpose:
//   - background, background-color, color: Gmail's dark-mode rewriter and
//     Outlook key off inline colours (see the [data-ogsc] notes in generate.mjs).
//   - any declaration with !important (the hidden preheader).
//   - everything above the BODY_SECTIONS_START marker (header, lede, preheader):
//     pre-send-check and newsletter-sent-edits find the lede by its inline style.
// The generated classes go at the END of the <style> block so they win over
// earlier class rules the same way inline styles did.
const KEEP_INLINE = new Set(['background', 'background-color', 'color']);
const MARKER = 'BODY_SECTIONS_START';
export const CSS_BUDGET_BYTES = 12 * 1024;

function splitDecls(style) {
  return style.split(';').map(d => d.trim()).filter(Boolean);
}

export function compactEmailHtml(html, { minCount = 3, minLen = 24 } = {}) {
  // Rollback switch: NEWSLETTER_COMPACT_DISABLED=1 writes the old all-inline HTML.
  if (process.env.NEWSLETTER_COMPACT_DISABLED === '1') return html;
  const styleEnd = html.indexOf('</style>');
  const markerAt = html.indexOf(MARKER);
  // The generated CSS is spliced in before </style>, so the style block must
  // sit above the marker; otherwise only collapse whitespace.
  if (styleEnd < 0 || markerAt < 0 || styleEnd > markerAt) return collapseWhitespace(html);
  const head = html.slice(0, markerAt);
  let body = html.slice(markerAt);

  const counts = new Map();
  for (const m of body.matchAll(/\sstyle="([^"]*)"/g)) counts.set(m[1], (counts.get(m[1]) || 0) + 1);

  const classFor = new Map(); // style string -> { cls, inline }
  const rules = [];
  // Gmail drops the whole <style> block when it grows too large (about 16 KB),
  // which would strip every class at once. Hoist the biggest savings first and
  // stop at CSS_BUDGET_BYTES of hoisted rules.
  const existingCss = html.slice(html.indexOf('<style'), styleEnd).length;
  let cssBytes = existingCss + 100; // + the comment line that introduces the rules
  const candidates = [...counts].filter(([style, n]) => n >= minCount && style.length >= minLen && !/url\(/i.test(style))
    .sort((a, b) => b[0].length * b[1] - a[0].length * a[1]);
  for (const [style] of candidates) {
    const decls = splitDecls(style);
    const hoist = [], inline = [];
    for (const d of decls) {
      const prop = d.slice(0, d.indexOf(':')).trim().toLowerCase();
      if (KEEP_INLINE.has(prop) || /!important/i.test(d)) inline.push(d); else hoist.push(d);
    }
    if (!hoist.length) continue;
    const cls = `z${rules.length.toString(36)}`;
    const rule = `.${cls}{${hoist.join(';')}}`;
    if (cssBytes + rule.length > CSS_BUDGET_BYTES) continue;
    cssBytes += rule.length;
    rules.push(rule);
    classFor.set(style, { cls, inline: inline.join(';') });
  }

  body = body.replace(/<([a-zA-Z][a-zA-Z0-9]*)(\s[^<>]*?)?>/g, (tag, name, attrs) => {
    if (!attrs || !attrs.includes('style="')) return tag;
    const sm = attrs.match(/\sstyle="([^"]*)"/);
    const hit = sm && classFor.get(sm[1]);
    if (!hit) return tag;
    let a = attrs.replace(sm[0], hit.inline ? ` style="${hit.inline}"` : '');
    if (/\sclass=["']/.test(a)) a = a.replace(/\sclass=(["'])([^"']*)\1/, (_, q, c) => ` class="${c} ${hit.cls}"`);
    else a = ` class="${hit.cls}"` + a;
    return `<${name}${a}>`;
  });

  const css = rules.length ? `\n  /* hoisted repeated inline styles (compact-html.mjs, BRO-9314) */\n  ${rules.join('')}\n` : '';
  const out = head.slice(0, styleEnd) + css + head.slice(styleEnd) + body;
  return collapseWhitespace(out);
}

// Indentation and blank lines only. A newline is kept wherever there was one,
// so text between inline elements keeps its space.
export function collapseWhitespace(html) {
  return html.replace(/\n[ \t]+/g, '\n').replace(/\n{2,}/g, '\n');
}

// Gmail measures the message as it arrives, after Resend rewrites every link
// for click tracking. Each tracked link is about this many bytes longer.
export const TRACKED_LINK_EXTRA_BYTES = 200;
export const GMAIL_CLIP_BYTES = 102 * 1024;

export function estimateDeliveredBytes(html) {
  const links = (html.match(/href="https?:\/\//g) || []).length;
  return { htmlBytes: Buffer.byteLength(html, 'utf8'), links, deliveredBytes: Buffer.byteLength(html, 'utf8') + links * TRACKED_LINK_EXTRA_BYTES };
}

// Resolve the effective declarations for one tag: its inline style plus any
// hoisted class rule. For checks that used to read the inline style alone.
export function effectiveStyle(html, tag) {
  const inline = (tag.match(/\sstyle="([^"]*)"/) || [])[1] || '';
  const classes = ((tag.match(/\sclass="([^"]*)"/) || [])[1] || '').split(/\s+/).filter(c => /^z[0-9a-z]+$/.test(c));
  let out = inline;
  for (const c of classes) {
    const m = html.match(new RegExp(`\\.${c}\\{([^}]*)\\}`));
    if (m) out += ';' + m[1];
  }
  return out;
}

// Pre-send size gate (BRO-9314). Hard when the HTML alone is past Gmail's
// limit (it will be clipped for certain); a soft banner note when the
// estimate with tracked links is past it or the HTML is over the 90 KB target.
export const TARGET_HTML_BYTES = 90 * 1024;
export function clipCheck(html) {
  const e = estimateDeliveredBytes(html);
  const kb = (n) => `${Math.round(n / 1024)} KB`;
  const hard = [], soft = [];
  if (e.htmlBytes > GMAIL_CLIP_BYTES) {
    hard.push(`Email is ${kb(e.htmlBytes)}, past Gmail's 102 KB clip: Gmail readers lose the end of it, including the unsubscribe link. Trim before sending.`);
  } else if (e.deliveredBytes > GMAIL_CLIP_BYTES) {
    soft.push(`Email is ${kb(e.htmlBytes)}, about ${kb(e.deliveredBytes)} once Resend rewrites its ${e.links} links: Gmail may clip the end of it.`);
  } else if (e.htmlBytes > TARGET_HTML_BYTES) {
    soft.push(`Email is ${kb(e.htmlBytes)}, over the 90 KB target (Gmail clips at 102 KB).`);
  }
  const styleBytes = (html.match(/<style[^>]*>[\s\S]*?<\/style>/gi) || []).reduce((n, b) => n + b.length, 0);
  if (styleBytes > 16 * 1024) soft.push(`<style> block is ${kb(styleBytes)}: Gmail drops style blocks past about 16 KB, which would strip the card styling.`);
  return { ...e, styleBytes, hard, soft };
}
