#!/usr/bin/env node
/**
 * wake-board-worker.js (BRO-10179): is a request to start a board worker early waiting? Run by the
 * hourly cloud task (docs/cloud-routines/worker-wake.md), which starts the worker. Read-only.
 * Prints `WAKE-REQUESTED <iso>` or `NONE`. Exit 1 with the reason when GitHub could not be asked,
 * so a failed look is never read as "nothing waiting".
 */
'use strict';
const { execFileSync } = require('child_process');
const { newestWakeRequest, runsPath } = require('./lib/board-worker-wake.js');

try {
  const now = Date.now();
  const out = execFileSync('gh', ['api', `repos/thomaspryor/Broadwayscore/${runsPath(now)}`], { encoding: 'utf8', timeout: 30000, maxBuffer: 1 << 25, stdio: ['ignore', 'pipe', 'pipe'] });
  const at = newestWakeRequest(JSON.parse(out), { now });
  console.log(at ? `WAKE-REQUESTED ${at}` : 'NONE');
} catch (e) {
  console.error(`could not read wake requests: ${String((e && (e.stderr || e.message)) || e).trim().slice(0, 200)}`);
  process.exitCode = 1;
}
