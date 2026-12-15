#!/usr/bin/env node
/**
 * scheduled-task-health.js — prints a verdict per Claude scheduled task (BRO-9416).
 * Read-only. Input: JSON on stdin, either an array of list_triggers entries or
 * {"triggers":[...], "archived":["session_x"]}. Exit 1 if any task is unhealthy.
 * Classifier: scripts/lib/scheduled-task-health.js.
 */
'use strict';
const { classifyAll, formatReport } = require('./lib/scheduled-task-health.js');

let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  const j = JSON.parse(s);
  const tasks = Array.isArray(j) ? j : j.triggers || j.data || [];
  const results = classifyAll(tasks, Date.now(), { archivedSessions: Array.isArray(j) ? [] : j.archived || [] });
  console.log(formatReport(results));
  process.exit(results.some((r) => r.verdict === 'unhealthy') ? 1 : 0);
});
