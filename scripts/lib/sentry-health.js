'use strict';

// BRO-10311: a project-readable token can still be denied the org sessions
// endpoint used by the app watcher. Both reads must work before calling it healthy.
async function checkSentryAccess({ token, org = 'broadway-scorecard', httpsGet }) {
  if (!token) return { name: 'Sentry', status: 'skip', message: 'Token not set' };

  const headers = { Authorization: `Bearer ${token}` };
  const res = await httpsGet(`https://sentry.io/api/0/projects/${encodeURIComponent(org)}/broadway-scorecard/`, headers);

  if (res.status === 401) return { name: 'Sentry', status: 'fail', message: 'Token invalid or expired' };
  if (res.status === 403) return { name: 'Sentry', status: 'fail', message: 'Project read denied (HTTP 403); check token permissions' };
  if (res.status !== 200) return { name: 'Sentry', status: 'warn', message: `Project read: unexpected status ${res.status}` };

  let project;
  try { project = JSON.parse(res.body); } catch { /* Report malformed JSON below. */ }
  if (!project || !/^\d+$/.test(String(project.id ?? ''))) {
    return { name: 'Sentry', status: 'warn', message: 'Project response missing a valid id; sessions access not verified' };
  }

  // Same status-count read as the watcher, bounded to one day and its project.
  // An empty groups array is healthy access, not evidence of a crashed session.
  const params = new URLSearchParams({
    project: String(project.id), statsPeriod: '1d', interval: '1h',
    field: 'sum(session)', groupBy: 'session.status',
  });
  const sessions = await httpsGet(`https://sentry.io/api/0/organizations/${encodeURIComponent(org)}/sessions/?${params}`, headers);
  if (sessions.status === 403) {
    return { name: 'Sentry', status: 'fail', message: 'Sessions read denied (HTTP 403); check org:read permission. App watcher cannot read crash counts.' };
  }
  if (sessions.status === 401) {
    return { name: 'Sentry', status: 'fail', message: 'Sessions read unauthorized (HTTP 401); token invalid or expired' };
  }
  if (sessions.status !== 200) {
    return { name: 'Sentry', status: 'warn', message: `Sessions read: unexpected status ${sessions.status}` };
  }
  let data;
  try { data = JSON.parse(sessions.body); } catch { /* Report malformed JSON below. */ }
  if (!Array.isArray(data?.groups)) {
    return { name: 'Sentry', status: 'warn', message: 'Unexpected sessions response; crash-count access not verified' };
  }
  return { name: 'Sentry', status: 'pass', message: 'Token valid; project and sessions readable' };
}

module.exports = { checkSentryAccess };
