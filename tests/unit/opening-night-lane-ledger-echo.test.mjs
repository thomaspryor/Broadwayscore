// BRO-8657: the lane ledger lives on the runner and is gone after the night, so every stage is also echoed to the job
// log. Real function (CLAUDE.md section 15); temp dir only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ledger = require('../../scripts/lib/opening-night-lane/ledger.js');

test('echo is on in CI, off under node --test and with LANE_LEDGER_ECHO=0', () => {
  assert.equal(ledger.echoEnabled({ GITHUB_ACTIONS: 'true' }), true);
  assert.equal(ledger.echoEnabled({ LANE_LEDGER_ECHO: '1' }), true);
  assert.equal(ledger.echoEnabled({}), false);
  assert.equal(ledger.echoEnabled({ GITHUB_ACTIONS: 'true', LANE_LEDGER_ECHO: '0' }), false);
  assert.equal(ledger.echoEnabled({ GITHUB_ACTIONS: 'true', NODE_TEST_CONTEXT: 'child-v8' }), false);
});

test('appendEvent writes one log line per stage when echo is on', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lane-ledger-echo-'));
  const saved = { ...process.env }; const lines = []; const orig = console.log;
  try {
    delete process.env.NODE_TEST_CONTEXT; process.env.LANE_LEDGER_ECHO = '1';
    console.log = (m) => lines.push(String(m));
    ledger.appendEvent(dir, { show: 'test-show-2026', night: '2026-12-01', reviewKey: 'https://example.com/r', stage: 'scored', at: Date.parse('2026-12-02T04:33:00Z') });
  } finally { console.log = orig; process.env = saved; fs.rmSync(dir, { recursive: true, force: true }); }
  assert.deepEqual(lines, ['[lane-ledger] 2026-12-02T04:33:00.000Z scored https://example.com/r']);
});
