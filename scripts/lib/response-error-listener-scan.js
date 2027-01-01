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
 * Responses are recognised by how they are bound: the one parameter of a callback
 * given (inline or by name) to .get()/.request()/on('response'). Anywhere else, a
 * parameter or variable counts when it is called res/resp/response/incoming. A server's incoming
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

  const declares = (pattern, name) => (ts.isIdentifier(pattern) ? pattern.text === name
    : pattern.elements.some((e) => e.name && declares(e.name, name)));
  // The function (as a parameter) or block (as a local variable) that declares `name`, seen from `node`.
  const ownerOf = (node, name) => {
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isBlock(n) || ts.isSourceFile(n)) {
        for (const s of n.statements) {
          if (ts.isVariableStatement(s) && s.declarationList.declarations.some((d) => declares(d.name, name))) return n;
        }
      }
      if (isFn(n) && n.parameters.some((p) => declares(p.name, name))) return n;
    }
    return null;
  };
  // The smallest piece of code that always runs together with `n`: its block, or the
  // brace-less branch, case, ternary arm or `a && ...` right side it sits in.
  const LOGICAL = new Set([ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken]);
  const blockOf = (n) => {
    for (; ; n = n.parent) {
      const p = n.parent;
      if (!p || ts.isBlock(n) || isFn(n) || ts.isCaseOrDefaultClause(n)) return n;
      if (ts.isIfStatement(p) && n !== p.expression) return n;
      if (ts.isIterationStatement(p, false) && n === p.statement) return n;
      if (ts.isConditionalExpression(p) && n !== p.condition) return n;
      if (ts.isBinaryExpression(p) && n === p.right && LOGICAL.has(p.operatorToken.kind)) return n;
    }
  };
  const within = (n, outer) => n.pos >= outer.pos && n.end <= outer.end;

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

  const calleeName = (c) => (ts.isPropertyAccessExpression(c.expression) ? c.expression.name.text : ts.isIdentifier(c.expression) ? c.expression.text : '');
  const takesResponse = (c) => /^(get|request)$/.test(calleeName(c)) || eventCall(c) === 'response';
  // Functions handed over by name: https.get(url, onResponse).
  const callbacks = new Set();
  (function collect(n) {
    if (ts.isCallExpression(n) && takesResponse(n)) for (const a of n.arguments) if (ts.isIdentifier(a)) callbacks.add(a.text);
    ts.forEachChild(n, collect);
  })(sf);

  // Is `name`, declared by `owner`, an HTTP response?
  const isResponse = (owner, name) => {
    const params = isFn(owner) ? owner.parameters : [];
    const at = params.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === name);
    // A response callback takes one argument; .get(route, (req, res) => ...) is a server's.
    if (at === 0 && params.length === 1) {
      const call = owner.parent;
      if (ts.isCallExpression(call) && call.arguments.includes(owner) && takesResponse(call)) return true;
      const named = owner.name || (ts.isVariableDeclaration(call) && call.name);
      if (named && ts.isIdentifier(named) && callbacks.has(named.text)) return true;
    }
    // A helper such as readBody(res, limit), or a local variable: judge by its name.
    return /^(res|resp|response|incoming)\d*$/i.test(name);
  };

  const readers = new Map(); // one per declared response
  const slot = (id) => {
    const fn = ownerOf(id, id.text);
    if (!fn || !isResponse(fn, id.text)) return null;
    const key = `${fn.pos}:${id.text}`;
    if (!readers.has(key)) readers.set(key, { name: id.text, reads: [], closes: [], guards: [] });
    return readers.get(key);
  };
  const visit = (n) => {
    if (ts.isCallExpression(n)) {
      const ev = eventCall(n);
      if (ev === 'end' || ev === 'error' || ev === 'close') {
        const r = receiver(n);
        const s = ts.isIdentifier(r) ? slot(r) : null;
        const named = ts.isIdentifier(n.arguments[1]) ? n.arguments[1].text : null;
        if (s && ev === 'end') s.reads.push({ node: n, how: 'end', named });
        if (s && ev === 'close' && named) s.closes.push({ named, block: blockOf(n) });
        if (s && ev === 'error') s.guards.push(blockOf(n));
      } else if (ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === 'pipe') {
        const r = receiver(n);
        const s = ts.isIdentifier(r) ? slot(r) : null;
        if (s) s.reads.push({ node: n, how: 'pipe' });
      } else {
        if (/^(pipeline|finished)$/.test(calleeName(n))) {
          for (const a of n.arguments) if (ts.isIdentifier(a)) { const s = slot(a); if (s) s.guards.push(blockOf(n)); }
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
    for (const { node, how, named } of s.reads) {
      if (s.guards.some((g) => within(node, g))) continue; // a listener in another branch does not count
      if (named && s.closes.some((c) => c.named === named && within(node, c.block))) continue;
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
