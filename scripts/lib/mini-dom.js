'use strict';
/**
 * mini-dom.js: a small, dependency-free HTML tree for our own generated email
 * HTML (owner-plain-email.js). Owner emails are sent from workflows that run
 * without `npm ci` (the morning digest, every sendEmailAlert caller), so the
 * plain-text transform cannot load cheerio.
 *
 * Lenient by design: unknown closing tags are ignored, an unclosed element is
 * closed by its parent's closing tag. Text and attribute values are kept as
 * written (entities stay encoded), so serialize(parse(x)) round-trips.
 */

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const RAW = new Set(['script', 'style', 'title', 'textarea']);
// Opening one of these closes an open sibling of the listed kinds.
const AUTO_CLOSE = { td: ['td', 'th'], th: ['td', 'th'], tr: ['tr', 'td', 'th'], li: ['li'], p: ['p'] };

function el(name, attrs = {}) { return { type: 'tag', name, attrs, children: [], parent: null }; }
function txt(data) { return { type: 'text', data, parent: null }; }

function parseAttrs(s) {
  const attrs = {};
  const re = /([^\s"'=<>\/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`]+)))?/g;
  let m;
  while ((m = re.exec(s))) {
    const v = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3].replace(/"/g, '&quot;') : m[4] !== undefined ? m[4] : '';
    attrs[m[1].toLowerCase()] = v;
  }
  return attrs;
}

function append(parent, node) { node.parent = parent; parent.children.push(node); }

function parse(html) {
  const root = el('#root');
  const stack = [root];
  const top = () => stack[stack.length - 1];
  const re = /<!--[\s\S]*?-->|<![^>]*>|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|[^<]+|</g;
  let m;
  while ((m = re.exec(html))) {
    const tok = m[0];
    if (tok.startsWith('<!')) continue; // comments, doctype
    if (m[1]) {
      const name = m[1].toLowerCase();
      const i = stack.map((n) => n.name).lastIndexOf(name);
      if (i > 0) stack.length = i;
      continue;
    }
    if (m[2]) {
      const name = m[2].toLowerCase();
      const closes = AUTO_CLOSE[name];
      if (closes) {
        for (let i = stack.length - 1; i > 0; i--) {
          if (closes.includes(stack[i].name)) { stack.length = i; break; }
          if (['table', 'tbody', 'thead', 'ul', 'ol', 'div', 'body'].includes(stack[i].name)) break;
        }
      }
      // "<a href=http://x/>" ends in an unquoted value, not a self-closing tag.
      let attrSrc = m[3] || '';
      let selfClose = !!m[4];
      if (selfClose && attrSrc && !/[\s"']$/.test(attrSrc)) { attrSrc += '/'; selfClose = false; }
      const node = el(name, parseAttrs(attrSrc));
      append(top(), node);
      if (RAW.has(name)) {
        const end = html.toLowerCase().indexOf(`</${name}`, re.lastIndex);
        const stop = end === -1 ? html.length : end;
        if (stop > re.lastIndex) append(node, txt(html.slice(re.lastIndex, stop)));
        const close = end === -1 ? html.length : html.indexOf('>', end) + 1;
        re.lastIndex = close || html.length;
        continue;
      }
      if (!VOID.has(name) && !selfClose) stack.push(node);
      continue;
    }
    append(top(), txt(tok));
  }
  return root;
}

function serialize(node) {
  if (node.type === 'text') return node.data;
  const inner = node.children.map(serialize).join('');
  if (node.name === '#root') return inner;
  const attrs = Object.entries(node.attrs).map(([k, v]) => (v === '' && k !== 'alt' && k !== 'href' ? ` ${k}` : ` ${k}="${String(v).replace(/"/g, '&quot;')}"`)).join('');
  if (VOID.has(node.name)) return `<${node.name}${attrs}>`;
  return `<${node.name}${attrs}>${inner}</${node.name}>`;
}

const innerHTML = (node) => node.children.map(serialize).join('');

/** Visible text, entities for spaces decoded, so emptiness checks work. */
function textOf(node) {
  if (node.type === 'text') return node.parent && RAW.has(node.parent.name) ? '' : node.data;
  return node.children.map(textOf).join('');
}

/** All element descendants in document order (a snapshot). */
function all(node, pred = () => true) {
  const out = [];
  const walk = (n) => { for (const c of n.children || []) if (c.type === 'tag') { if (pred(c)) out.push(c); walk(c); } };
  walk(node);
  return out;
}

const byTag = (node, names) => { const s = new Set(names); return all(node, (n) => s.has(n.name)); };

function isAttached(node, root) {
  for (let n = node; n; n = n.parent) if (n === root) return true;
  return false;
}

function remove(node) {
  const p = node.parent;
  if (!p) return;
  p.children.splice(p.children.indexOf(node), 1);
  node.parent = null;
}

/** Replace node with the nodes parsed from html. */
function replaceWithHtml(node, html) {
  const p = node.parent;
  if (!p) return;
  const frag = parse(html).children;
  const i = p.children.indexOf(node);
  p.children.splice(i, 1, ...frag);
  for (const c of frag) c.parent = p;
  node.parent = null;
}

function setInnerHtml(node, html) {
  for (const c of node.children) c.parent = null;
  node.children = [];
  for (const c of parse(html).children) append(node, c);
}

function insertAt(parent, index, node) { node.parent = parent; parent.children.splice(index, 0, node); }
function after(node, text) { const p = node.parent; if (p) insertAt(p, p.children.indexOf(node) + 1, txt(text)); }
function before(node, text) { const p = node.parent; if (p) insertAt(p, p.children.indexOf(node), txt(text)); }
function nextSibling(node) { const p = node.parent; return p ? p.children[p.children.indexOf(node) + 1] || null : null; }
function prevSibling(node) { const p = node.parent; return p ? p.children[p.children.indexOf(node) - 1] || null : null; }

module.exports = { parse, serialize, innerHTML, textOf, all, byTag, isAttached, remove, replaceWithHtml, setInnerHtml, after, before, nextSibling, prevSibling, el, txt, append };
