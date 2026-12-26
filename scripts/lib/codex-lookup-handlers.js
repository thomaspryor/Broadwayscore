'use strict';
// BRO-9566: the fetch side of the Codex look-up server. Every handler is a fixed, read-only call
// with validated arguments (codex-lookup.js parseRequest); none takes a URL, a path or a mutation.
// Each returns plain text; the server redacts and caps it.


const REPO = 'thomaspryor/Broadwayscore';
const SENTRY_BASE = 'https://sentry.io/api/0';
const GH_BASE = 'https://api.github.com';
const CALL_TIMEOUT_MS = 45_000;

const stripQuery = (u) => String(u || '').replace(/[?#].*$/, '');
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined && o[k] !== null).map((k) => [k, o[k]]));
const lines = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n');

function linearGraphql() {
  return require('./linear-client.js').graphql;
}

const LINEAR_ISSUE_Q = `query($id: String!) { issue(id: $id) {
  identifier title url priority createdAt updatedAt completedAt canceledAt
  state { name } labels { nodes { name } } description } }`;
const LINEAR_COMMENTS_Q = `query($id: String!) { issue(id: $id) { identifier
  comments(first: 100, orderBy: createdAt) { nodes { createdAt body user { name } } } } }`;
const LINEAR_SEARCH_Q = `query($filter: IssueFilter!, $first: Int!) {
  issues(first: $first, filter: $filter, orderBy: createdAt) {
    nodes { identifier title createdAt state { name } labels { nodes { name } } }
    pageInfo { hasNextPage } } }`;

/** linear search flags -> a GraphQL IssueFilter value (sent as a variable, never spliced into the query). */
function linearSearchFilter(flags) {
  const filter = { team: { key: { eq: 'BRO' } } };
  if (flags.text) filter.or = [{ title: { containsIgnoreCase: flags.text } }, { description: { containsIgnoreCase: flags.text } }];
  if (flags.state) filter.state = { name: { eqIgnoreCase: flags.state } };
  if (flags.label) filter.labels = { some: { name: { eqIgnoreCase: flags.label } } };
  if (flags['created-after']) filter.createdAt = { gte: new Date(flags['created-after']).toISOString() };
  return filter;
}

async function linear(req, { graphql = linearGraphql() } = {}) {
  const opts = { timeoutMs: 30_000, maxAttempts: 2 };
  if (req.verb === 'linear issue') {
    const d = await graphql(LINEAR_ISSUE_Q, { id: req.positional[0] }, opts);
    const i = d && d.issue;
    if (!i) return `${req.positional[0]}: no such card`;
    return [
      `${i.identifier}: ${i.title}`,
      `state: ${i.state && i.state.name} | priority: ${i.priority} | labels: ${((i.labels && i.labels.nodes) || []).map((l) => l.name).join(', ') || 'none'}`,
      `created ${i.createdAt} | updated ${i.updatedAt}${i.completedAt ? ` | completed ${i.completedAt}` : ''}${i.canceledAt ? ` | canceled ${i.canceledAt}` : ''}`,
      '', i.description || '(no description)',
    ].join('\n');
  }
  if (req.verb === 'linear comments') {
    const d = await graphql(LINEAR_COMMENTS_Q, { id: req.positional[0] }, opts);
    const i = d && d.issue;
    if (!i) return `${req.positional[0]}: no such card`;
    const all = ((i.comments && i.comments.nodes) || []).slice().sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    const n = Number(req.flags.limit || 30);
    const shown = all.slice(-n);
    return [`${i.identifier}: ${all.length} comment(s)${all.length > shown.length ? `, newest ${shown.length} shown` : ''}${all.length >= 100 ? ' (only the newest 100 read)' : ''}`,
      ...shown.map((c) => `--- ${c.createdAt}${c.user && c.user.name ? ` (${c.user.name})` : ''}\n${c.body}`)].join('\n');
  }
  if (req.verb === 'linear search') {
    const first = Number(req.flags.limit || 50);
    const d = await graphql(LINEAR_SEARCH_Q, { filter: linearSearchFilter(req.flags), first }, opts);
    const nodes = (d && d.issues && d.issues.nodes) || [];
    const more = !!(d && d.issues && d.issues.pageInfo && d.issues.pageInfo.hasNextPage);
    return [`${nodes.length} card(s)${more ? ' (MORE EXIST: this is not a full count; narrow the filter)' : ' (complete)'}`,
      ...nodes.map((i) => `${i.identifier} | ${i.state && i.state.name} | ${i.createdAt} | ${i.title}${(i.labels && i.labels.nodes.length) ? ` | ${i.labels.nodes.map((l) => l.name).join(',')}` : ''}`)].join('\n');
  }
  throw new Error(`no handler for ${req.verb}`);
}

async function posthog(req, { query = require('./posthog-query.js').phQueryFull, hogql } = {}) {
  const d = await query(hogql, { timeoutMs: CALL_TIMEOUT_MS, retryDelaysMs: [] });
  const cols = (d && d.columns) || [];
  const rows = (d && d.results) || [];
  return [`${rows.length} row(s)`, cols.join('\t'), ...rows.slice(0, 500).map((r) => (Array.isArray(r) ? r.map((v) => (v && typeof v === 'object' ? JSON.stringify(v) : String(v))).join('\t') : JSON.stringify(r)))].join('\n');
}

async function sentryGet(p, env, doFetch = fetch) {
  const res = await doFetch(`${SENTRY_BASE}${p}`, { headers: { Authorization: `Bearer ${env.SENTRY_AUTH_TOKEN}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`Sentry API ${res.status} on ${p.split('?')[0]}`);
  return res.json();
}

const SENTRY_TAGS = new Set(['release', 'environment', 'browser', 'browser.name', 'os.name', 'device.family', 'level', 'handled', 'mechanism', 'transaction', 'url']);

/** A Sentry event reduced to what debugging needs: no user, request, contexts or breadcrumb text. */
function sentryEventSummary(e) {
  const tags = Object.fromEntries(((e && e.tags) || []).filter((t) => SENTRY_TAGS.has(t.key)).map((t) => [t.key, t.key === 'url' ? stripQuery(t.value) : t.value]));
  const out = [`event ${e.eventID || e.id} at ${e.dateCreated} | release ${tags.release || (e.release && e.release.version) || 'unknown'}`, `tags: ${JSON.stringify(tags)}`];
  if (e.message || e.title) out.push(`message: ${String(e.message || e.title).slice(0, 500)}`);
  for (const entry of (e.entries || [])) {
    // Counts only: breadcrumb text can hold what a visitor typed or the pages they opened.
    if (entry.type === 'breadcrumbs' && entry.data && Array.isArray(entry.data.values)) {
      const by = new Map();
      for (const b of entry.data.values) { const c = String((b && b.category) || ''); const k = /^[\w.-]{1,30}$/.test(c) ? c : 'other'; by.set(k, (by.get(k) || 0) + 1); }
      out.push(`breadcrumbs (counts only): ${[...by].map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}`);
    }
    if (entry.type !== 'exception') continue;
    for (const v of ((entry.data && entry.data.values) || []).slice(0, 3)) {
      out.push(`exception: ${v.type}: ${String(v.value || '').slice(0, 500)}`);
      const frames = ((v.stacktrace && v.stacktrace.frames) || []).slice().reverse();
      const app = frames.filter((f) => f.inApp);
      // Site code is minified to one line, so the column is what finds the place in a source map (BRO-9919).
      const shown = (app.length ? app : frames).slice(0, 12);
      for (const f of shown) out.push(`  at ${f.function || '?'} (${stripQuery(f.filename || f.absPath || '?')}:${f.lineNo || '?'}${f.colNo ? `:${f.colNo}` : ''})`);
      if (frames.length > shown.length) out.push(`  (${shown.length} of ${frames.length} frames shown, ${app.length} in our own code)`);
    }
  }
  return out.join('\n');
}

async function sentry(req, { env = process.env, doFetch = fetch } = {}) {
  const org = encodeURIComponent(env.SENTRY_ORG);
  const project = encodeURIComponent(env.SENTRY_PROJECT || 'broadway-scorecard');
  if (req.verb === 'sentry issue') {
    const id = req.positional[0];
    const i = await sentryGet(`/organizations/${org}/issues/${id}/`, env, doFetch);
    const head = pick(i, ['id', 'shortId', 'title', 'culprit', 'status', 'substatus', 'level', 'count', 'userCount', 'firstSeen', 'lastSeen', 'permalink']);
    let latest = '(latest event unavailable)';
    try { latest = sentryEventSummary(await sentryGet(`/organizations/${org}/issues/${id}/events/latest/`, env, doFetch)); } catch (e) { latest = `(latest event unavailable: ${e.message})`; }
    const first = i.firstRelease && i.firstRelease.version; const last = i.lastRelease && i.lastRelease.version;
    return [JSON.stringify(head), `first release: ${first || '?'} | last release: ${last || '?'}`, '', 'latest event:', latest].join('\n');
  }
  if (req.verb === 'sentry events') {
    const n = Number(req.flags.limit || 10);
    const evs = await sentryGet(`/organizations/${org}/issues/${req.positional[0]}/events/?per_page=${n}`, env, doFetch);
    return lines([`${evs.length} event(s)`, ...evs.slice(0, n).map((e) => {
      const rel = ((e.tags || []).find((t) => t.key === 'release') || {}).value;
      return `${e.dateCreated} | release ${rel || '?'} | ${String(e.message || e.title || '').slice(0, 200)}`;
    })]);
  }
  if (req.verb === 'sentry search') {
    const n = Number(req.flags.limit || 10);
    const list = await sentryGet(`/projects/${org}/${project}/issues/?query=${encodeURIComponent(req.positional[0])}&limit=${n}`, env, doFetch);
    return lines([`${list.length} issue(s)`, ...list.map((i) => `${i.id} ${i.shortId} | ${i.status} | events ${i.count} | users ${i.userCount} | last ${i.lastSeen} | ${String(i.title).slice(0, 200)}`)]);
  }
  throw new Error(`no handler for ${req.verb}`);
}

async function ghJson(p, env, doFetch = fetch) {
  const res = await doFetch(`${GH_BASE}${p}`, { headers: { Authorization: `token ${env.GH_TOKEN || env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'bsc-codex-lookup' }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`GitHub API ${res.status} on ${p.split('?')[0]}`);
  return res.json();
}

async function github(req, { env = process.env, doFetch = fetch } = {}) {
  if (req.verb === 'gh runs') {
    const q = new URLSearchParams({ per_page: String(req.flags.limit || 20) });
    if (req.flags.status) q.set('status', req.flags.status);
    if (req.flags.branch) q.set('branch', req.flags.branch);
    const base = req.flags.workflow ? `/repos/${REPO}/actions/workflows/${encodeURIComponent(req.flags.workflow)}/runs` : `/repos/${REPO}/actions/runs`;
    const d = await ghJson(`${base}?${q}`, env, doFetch);
    const runs = (d && d.workflow_runs) || [];
    const title = (r) => String(r.display_title || r.name || '').split('\n')[0].slice(0, 120);
    return lines([`${runs.length} run(s) of ${d.total_count} total`, ...runs.map((r) => `${r.id} | ${title(r)} | ${r.event} | ${r.status}/${r.conclusion || '-'} | ${r.head_branch} | ${String(r.head_sha).slice(0, 9)} | ${r.created_at}`)]);
  }
  if (req.verb === 'gh run') {
    const id = req.positional[0];
    const r = await ghJson(`/repos/${REPO}/actions/runs/${id}`, env, doFetch);
    const j = await ghJson(`/repos/${REPO}/actions/runs/${id}/jobs?per_page=100`, env, doFetch);
    return lines([`${r.id} | ${r.name} | ${r.event} | ${r.status}/${r.conclusion || '-'} | ${r.head_branch} | ${String(r.head_sha).slice(0, 9)} | ${r.created_at} | ${r.html_url}`,
      ...((j && j.jobs) || []).map((x) => {
        const failed = (x.steps || []).filter((s) => s.conclusion === 'failure').map((s) => s.name);
        return `  job ${x.id} | ${x.name} | ${x.status}/${x.conclusion || '-'}${failed.length ? ` | failed steps: ${failed.join('; ')}` : ''}`;
      })]);
  }
  if (req.verb === 'gh log') {
    const res = await doFetch(`${GH_BASE}/repos/${REPO}/actions/jobs/${req.positional[0]}/logs`, { headers: { Authorization: `token ${env.GH_TOKEN || env.GITHUB_TOKEN}`, 'User-Agent': 'bsc-codex-lookup' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GitHub API ${res.status} on job log`);
    const size = Number(res.headers && res.headers.get && res.headers.get('content-length'));
    if (size > 20 * 1024 * 1024) throw new Error(`job log is ${Math.round(size / 1048576)} MB, too big to read here`);
    // eslint-disable-next-line no-control-regex
    const all = (await res.text()).replace(/\u001b\[[0-9;]*m/g, '').split('\n');
    const n = Number(req.flags.tail || 200);
    return [`last ${Math.min(n, all.length)} of ${all.length} line(s)`, ...all.slice(-n)].join('\n');
  }
  throw new Error(`no handler for ${req.verb}`);
}

module.exports = { linear, posthog, sentry, github, linearSearchFilter, sentryEventSummary, REPO, CALL_TIMEOUT_MS };
