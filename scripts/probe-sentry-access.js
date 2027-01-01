#!/usr/bin/env node
'use strict';
/**
 * probe-sentry-access.js (BRO-10311): which Sentry reads can this token do, and
 * do any of them carry per-release crashed/abnormal session counts?
 * Read only. Prints token scopes, HTTP statuses and counts, never bodies.
 *
 * Usage: node scripts/cloud-run-script.js scripts/probe-sentry-access.js
 * Env: SENTRY_AUTH_TOKEN (+ SENTRY_ORG).
 */
require('./lib/cli-help').exitOnHelp(module);

const ORG = encodeURIComponent(process.env.SENTRY_ORG || 'broadway-scorecard');
const PROJECT = 'broadway-scorecard';
const API = 'https://sentry.io/api/0';

async function get(path) {
  try {
    const res = await fetch(`${API}${path}`, {
      headers: { Authorization: `Bearer ${process.env.SENTRY_AUTH_TOKEN}` }, signal: AbortSignal.timeout(30000),
    });
    let body = null;
    try { body = await res.json(); } catch { /* status is the answer */ }
    return { status: res.status, body };
  } catch (e) { return { status: 0, body: null }; }
}

/** What a releases answer says about sessions, as counts only. */
function healthSummary(body) {
  if (!Array.isArray(body)) return 'no release list';
  const rows = body.flatMap((r) => r.projects || []).filter((p) => p.healthData);
  // Field names from every row, not just the first: a count present on one release still counts.
  const keys = [...new Set(rows.flatMap((p) => Object.keys(p.healthData)))].filter((k) => /session|crash|abnormal/i.test(k));
  const sum = (k) => (keys.includes(k) ? rows.reduce((n, p) => n + (Number(p.healthData[k]) || 0), 0) : 'absent');
  const counts = ['totalSessions', 'sessionsCrashed', 'sessionsErrored', 'sessionsAbnormal'].map((k) => `${k}=${sum(k)}`).join(' ');
  return `first page: ${body.length} releases, ${rows.length} with healthData; ${counts}; fields=${keys.join(',') || 'none'}`;
}

async function main() {
  if (!process.env.SENTRY_AUTH_TOKEN) throw new Error('SENTRY_AUTH_TOKEN not set');
  const root = await get('/');
  console.log(`token: HTTP ${root.status}; scopes=${root.body?.auth?.scopes?.join(',') || 'not reported'}`);
  const project = await get(`/projects/${ORG}/${PROJECT}/`);
  console.log(`project: HTTP ${project.status}`);
  const id = String(project.body?.id ?? '4510890285400064');

  const sessions = `project=${id}&statsPeriod=14d&interval=1d&field=sum(session)&groupBy=session.status`;
  const stats = `project=${id}&statsPeriod=14d&interval=1d&field=sum(quantity)&groupBy=category&category=session`;
  const probes = {
    'org sessions': `/organizations/${ORG}/sessions/?${sessions}`,
    'org releases health': `/organizations/${ORG}/releases/?health=1&project=${id}&per_page=10`,
    'project releases health': `/projects/${ORG}/${PROJECT}/releases/?health=1&per_page=10`,
    'org stats_v2 sessions': `/organizations/${ORG}/stats_v2/?${stats}`,
    'project stats': `/projects/${ORG}/${PROJECT}/stats/`,
    'unhandled app issues': `/projects/${ORG}/${PROJECT}/issues/?query=${encodeURIComponent('error.unhandled:true has:dist')}&statsPeriod=14d`,
    'project events': `/projects/${ORG}/${PROJECT}/events/`,
  };
  for (const [name, path] of Object.entries(probes)) {
    const r = await get(path);
    let note = '';
    if (r.status === 200) {
      if (/health/.test(name)) note = healthSummary(r.body);
      else if (Array.isArray(r.body)) note = `${r.body.length} rows on first page`;
      else note = `${r.body?.groups?.length ?? 0} groups`;
    }
    console.log(`${name}: HTTP ${r.status}${note ? `; ${note}` : ''}`);
  }
}

if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
