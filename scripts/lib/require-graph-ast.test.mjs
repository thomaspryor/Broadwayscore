import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'acorn';
import { findTrackedCallerScripts, reachedName } from './require-graph-ast.js';

function fixtures(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'require-graph-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, code] of Object.entries(files)) writeFileSync(join(dir, file), code);
  return dir;
}

const targets = name => new Map([['service.js', new Set([name])]]);

// Only the three collectors walk the Program when resolving a named export.
// Observe that boundary without adding test hooks to the production module.
function probe(t, code, interrupt = false) {
  const dir = fixtures(t, { 'entry.js': code });
  let walks = 0;
  const parser = {
    parse(source, options) {
      const program = parse(source, options);
      Object.defineProperty(program, 'probe', {
        enumerable: true,
        get() {
          walks++;
          if (interrupt && walks === 1) throw new Error('incomplete walk');
        },
      });
      return program;
    },
  };
  return {
    check: name => reachedName(join(dir, 'entry.js'), 'run', parser, new Map(), new Set(), targets(name), {}),
    walks: () => walks,
  };
}

test('BRO-10012: one structural pass for repeated export checks, independent target decisions', t => {
  const p = probe(t, `
    let send;
    ({ alert: send } = require('./service'));
    function run() { send(); }
    module.exports = { run };
  `);
  assert.deepEqual(['alert', 'ledger', 'alert'].map(p.check), [true, false, true]);
  assert.equal(p.walks(), 1);
});

test('reuse an empty index but never publish an interrupted walk', t => {
  const empty = probe(t, '42;');
  assert.equal(empty.check('alert'), false);
  assert.equal(empty.check('alert'), false);
  assert.equal(empty.walks(), 1);
  const retry = probe(t, "const api = require('./service'); exports.run = () => api.alert();", true);
  assert.throws(() => retry.check('alert'), /incomplete walk/);
  assert.equal(retry.check('alert'), true);
  assert.equal(retry.walks(), 2);
});

test('preserve interleaved definitions, lazy require order and last export', t => {
  const dir = fixtures(t, {
    'entry.js': `
      let send;
      ({ alert: send } = require('./service'));
      function later() { const { ledger: send } = require('./service'); }
      function work() {}
      function nested() { const work = () => send(); }
      exports.run = () => {};
      module.exports = { run: work };
    `,
  });
  const check = name => reachedName(join(dir, 'entry.js'), 'run', { parse }, new Map(), new Set(), targets(name), {});
  // Match the existing file-wide binding heuristic, including nested declarations.
  assert.equal(check('alert'), true);
  assert.equal(check('ledger'), false);
});

test('alias mentions, unused imports, cycles and malformed scripts stay independent across scans', t => {
  const dir = fixtures(t, {
    'unused.js': "const {alert} = require('./service');",
    'alias.js': "const {alert: emit} = require('./service'); queue(emit);",
    'start.js': "const a = require('./middle'); a.run();",
    'middle.js': "const b = require('./tail'); exports.run = () => b.run();",
    'tail.js': "const s = require('./service'); exports.run = () => s.ledger();",
    'cycle.js': "const a = require('./sibling'); exports.run = () => a.run();",
    'sibling.js': "const b = require('./cycle'); exports.run = () => b.run();",
    'bad.js': "const {alert} = require('./service'); alert(); (",
  });
  const callers = (name, refs) => [...findTrackedCallerScripts(dir, targets(name), { referenceCountsAsReach: refs })].sort();
  assert.deepEqual(callers('alert', false), []);
  assert.deepEqual(callers('alert', true), ['alias.js']);
  assert.deepEqual(callers('ledger', false), ['middle.js', 'start.js', 'tail.js']);
  assert.deepEqual(callers('alert', false), []);
  const other = fixtures(t, { 'alias.js': "const {alert: emit} = require('./service'); emit();" });
  assert.deepEqual([...findTrackedCallerScripts(other, targets('alert'))], ['alias.js']);
});
