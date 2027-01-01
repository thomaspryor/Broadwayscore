'use strict';

/**
 * Find HTTP response readers that hang when the server drops the connection (BRO-10403).
 *
 * When a connection dies mid-body, Node emits 'error' (ECONNRESET, "aborted") on
 * the RESPONSE, never on the request, and only if someone listens. A promise that
 * settles on `res.on('end')` alone then never settles: the event loop drains and
 * the script exits 0 half-done. The request's own `req.on('error')` does not help.
 *
 * A reader is fine when the same response also has an 'error' listener, settles on
 * 'close' with the very function it gives 'end' ('close' fires on a drop too), or is
 * handed to stream pipeline()/finished(), which report the drop themselves. A
 * reader nothing waits on is exempted by a comment on its line or the line above:
 *   // response-error-ok: <why>
 *
 * Responses are recognised by how they are bound, not by being called `res`: the
 * callback parameter of a .get()/.request() call, an on('response') callback, or
 * the parameter of any other function that reads it like one. A server's incoming
 * request, process.stdin and a child process's pipes are not responses.
 */

const fs = require('node:fs');
const path = require('node:path');

const CODE = /\.(?:[cm]?js|[cm]?ts|tsx|jsx)$/;

function scanSource(src, file = 'x.js') {
  if (!/['"`]end['"`]|\.pipe\(/.test(src)) return [];
  const ts = require('typescript');
  const kind = /\.tsx$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?ts$/.test(file) ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
  const isFn = (n) => ts.isFunctionLike(n);

  // The function that declares `name` as a parameter, seen from `node`; null when a
  // nearer local variable of that name (or nothing) declares it.
  const ownerOf = (node, name) => {
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isBlock(n) || ts.isSourceFile(n)) {
        for (const s of n.statements) {
          if (ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) return null;
        }
      }
      if (isFn(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return n;
    }
    return null;
  };

  // `a.on('x', f).on('y', g)` -> the identifier/expression the chain hangs off.
  const EVENTS = new Set(['on', 'once', 'addListener', 'prependListener']);
  const eventCall = (n) => (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
    && EVENTS.has(n.expression.name.text) && n.arguments.length >= 2 && ts.isStringLiteralLike(n.arguments[0])
    ? n.arguments[0].text : null);
  const receiver = (n) => {
    let e = n.expression.expression;
    while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)
      && (EVENTS.has(e.expression.name.text) || ['setEncoding', 'resume'].includes(e.expression.name.text))) e = e.expression.expression;
    return e;
  };

  // Is `name`, a parameter of `fn`, an HTTP response?
  const isResponse = (fn, name) => {
    const at = fn.parameters.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === name);
    const call = fn.parent;
    if (at === 0 && call && ts.isCallExpression(call) && call.arguments.includes(fn)) {
      const callee = ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : ts.isIdentifier(call.expression) ? call.expression.text : '';
      if (/^(get|request)$/.test(callee)) return true;
      if (eventCall(call) === 'response') return true;
    }
    // (req, res) is a server handler: its first parameter is the incoming request.
    if (at === 0 && fn.parameters.length >= 2) return false;
    // A plain helper, e.g. function readBody(res): judge by what it is used for.
    return /^(res|resp|response|incoming|msg)\d*$/i.test(name);
  };

  const readers = new Map(); // `${fn.pos}:${name}` -> { ends, pipes, safe }
  const slot = (id) => {
    const fn = ownerOf(id, id.text);
    if (!fn || !isResponse(fn, id.text)) return null;
    const key = `${fn.pos}:${id.text}`;
    if (!readers.has(key)) readers.set(key, { name: id.text, reads: [], onEnd: new Set(), onClose: new Set(), safe: false });
    return readers.get(key);
  };
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const ev = eventCall(n);
      if (ev === 'end' || ev === 'error' || ev === 'close') {
        const r = receiver(n);
        const s = ts.isIdentifier(r) ? slot(r) : null;
        const named = ts.isIdentifier(n.arguments[1]) ? n.arguments[1].text : null;
        if (s && ev === 'end') { s.reads.push({ node: n, how: 'end' }); if (named) s.onEnd.add(named); }
        if (s && ev === 'close' && named) s.onClose.add(named);
        if (s && ev === 'error') s.safe = true;
      } else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'pipe' && ts.isIdentifier(n.expression.expression)) {
        const s = slot(n.expression.expression);
        if (s) s.reads.push({ node: n, how: 'pipe' });
      } else {
        const callee = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : ts.isIdentifier(n.expression) ? n.expression.text : '';
        if (/^(pipeline|finished)$/.test(callee)) {
          for (const a of n.arguments) if (ts.isIdentifier(a)) { const s = slot(a); if (s) s.safe = true; }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const lines = src.split('\n');
  const exempt = (line) => [lines[line - 1], lines[line - 2]].some((l) => /\/\/ response-error-ok: \S/.test(l || ''));
  const out = [];
  for (const s of readers.values()) {
    if (s.safe || [...s.onEnd].some((f) => s.onClose.has(f))) continue;
    for (const { node, how } of s.reads) {
      const at = node.expression.name.getStart(sf);
      const line = sf.getLineAndCharacterOfPosition(at).line + 1;
      if (exempt(line)) continue;
      out.push({ line, name: s.name, how, pos: node.getStart(sf) });
    }
  }
  return out.sort((a, b) => a.pos - b.pos);
}

/** Every unsafe reader under `dir` (repo-relative paths). Test files are skipped. */
function scanTree(root, dir = 'scripts') {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== 'node_modules') walk(f); continue; }
      if (!e.isFile() || !CODE.test(f) || /\.test\.[^.]+$/.test(f)) continue;
      const rel = path.relative(root, f).split(path.sep).join('/');
      for (const { line, name, how } of scanSource(fs.readFileSync(f, 'utf8'), f)) out.push({ file: rel, line, name, how });
    }
  };
  walk(path.join(root, dir));
  return out;
}

module.exports = { scanSource, scanTree };
