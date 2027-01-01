// BRO-10500: a dead tab must leave Chrome's own reason in the log, and every alert that
// renew-cookies.js can raise must be one it can also clear.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');
const { logCrashReason } = require('../../scripts/lib/browser-crash-retry.js');

test('a crash logs the reason, the page without its query, and the machine state', async () => {
  const cdp = Object.assign(new EventEmitter(), { send: async () => {} });
  const lines = [];
  await logCrashReason({ browser: () => ({ newBrowserCDPSession: async () => cdp, version: () => '159.0' }) }, (l) => lines.push(l));
  cdp.emit('Target.targetCreated', { targetInfo: { targetId: 'a', type: 'page', url: 'https://accounts.wsj.com/login?token=SECRET' } });
  cdp.emit('Target.targetCrashed', { targetId: 'a', status: 'oom', errorCode: 5 });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /oom \(code 5\) on page https:\/\/accounts\.wsj\.com\/login,.*Chrome 159\.0; free memory/);
  assert.doesNotMatch(lines[0], /SECRET/);
});

test('a browser with no debugger never breaks the sign-in', async () => {
  const lines = [];
  await logCrashReason({ browser: () => null }, (l) => lines.push(l));
  assert.match(lines[0], /will not be logged/);
});

test('every kind of cookie-renew alert is cleared somewhere', () => {
  const src = fs.readFileSync(path.join(ROOT, 'scripts/renew-cookies.js'), 'utf8');
  const raised = new Set([...src.matchAll(/kind: '([\w-]+)'/g)].map((m) => m[1]));
  const cleared = new Set([...src.matchAll(/clearAlerts\(\w+, \[([^\]]+)\]/g)].flatMap((m) => m[1].match(/[\w-]+/g)));
  assert.ok(raised.size >= 4);
  assert.deepEqual([...raised, 'needs-human'].filter((k) => !cleared.has(k)), []);
  // The login stop and its alert end together, and nowhere else.
  assert.equal(src.match(/needsHuman = null/g).length, 1);
  assert.match(src, /needsHuman = null; if \(!opts\.probeOnly\) clearAlerts\(outlet, \['needs-human'\]\)/);
  assert.match(src, /!g\.state\.needsHuman\) liftStop\(\);\s+Object\.assign\(state, g\.state\)/);
  assert.equal(src.match(/'needs-human'\]/g).length, 1);
});

test('the one-time code never reaches the log', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts/wsj-otp-login.js'), 'utf8'), /console\.\w+\([^\n]*\$\{code\}/);
});
