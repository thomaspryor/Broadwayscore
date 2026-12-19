#!/usr/bin/env node
/**
 * scheduled-task-health.js — prints a verdict per Claude scheduled task (BRO-9416).
 * Read-only. Input: JSON on stdin, either an array of list_triggers entries or
 * {"triggers":[...], "archived":["session_x"]}. Exit 1 if any task is unhealthy, 2 on bad input (never a health verdict).
 * Classifier: scripts/lib/scheduled-task-health.js.
 */
'use strict';
const { classifyAll, formatReport } = require('./lib/scheduled-task-health.js');

let s = '';
process.stdin.on('data', (d) => (s += d)).on('end', () => {
  let j;
  try { j = JSON.parse(s); } catch (e) { console.error(`INPUT ERROR: stdin is not JSON (${e.message})`); process.exit(2); }
  const tasks = Array.isArray(j) ? j : j && (j.triggers || j.data);
  const archived = Array.isArray(j) ? [] : j && j.archived === undefined ? [] : j && j.archived;
  if (!Array.isArray(tasks) || tasks.length === 0 || !Array.isArray(archived)) {
    console.error('INPUT ERROR: need a non-empty array of tasks (or {triggers|data:[...], archived:[...]}); exit 2 is not a health verdict');
    process.exit(2);
  }
  const results = classifyAll(tasks, Date.now(), { archivedSessions: archived });
  console.log(formatReport(results));
  process.exit(results.some((r) => r.verdict === 'unhealthy') ? 1 : 0);
});
