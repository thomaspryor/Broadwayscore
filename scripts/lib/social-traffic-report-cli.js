#!/usr/bin/env node
/**
 * Read-only: do our social posts get real views and drive site traffic? (BRO-9187)
 * Buffer post metrics + PostHog utm sessions/sign-ups, joined by utm source+campaign.
 * Usage: node scripts/lib/social-traffic-report-cli.js [--days=30]
 * Traffic is campaign-level (utm source+campaign), not per post; Instagram captions use a bio link with no utm, so its traffic is unattributed.
 * Note: PostHog has no sign-up event for social visitors (30-day event list checked), so 'signups' = rating_submitted, the closest account action.
 * Env: BUFFER_API_KEY (the agent proxy injects the real one for api.buffer.com), POSTHOG_PERSONAL_API_KEY.
 */

// Own tiny client: in cloud sessions the proxy injects the Buffer credential only when no Authorization header is sent.
async function gql(query, variables = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.BUFFER_API_KEY) headers.Authorization = `Bearer ${process.env.BUFFER_API_KEY}`;
  const res = await fetch(process.env.BUFFER_API_URL || 'https://api.buffer.com', { method: 'POST', headers, body: JSON.stringify({ query, variables }), signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Buffer HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const body = await res.json();
  if (body.errors && body.errors.length) throw new Error(`Buffer: ${body.errors.map(e => e.message).join('; ')}`);
  return body.data;
}
async function listChannels() {
  const orgs = (await gql('query { account { organizations { id } } }')).account.organizations;
  const out = [];
  for (const o of orgs) {
    const d = await gql('query Ch($org: OrganizationId!) { channels(input: { organizationId: $org }) { id service isDisconnected } }', { org: o.id });
    out.push(...d.channels.filter(c => !c.isDisconnected).map(c => ({ ...c, organizationId: o.id })));
  }
  return out;
}
const { phQuery, REAL_USERS_WHERE } = require('./posthog-query');
const L = require('./social-traffic-analysis');

const rawDays = +((process.argv.find(a => a.startsWith('--days=')) || '--days=30').split('=')[1]);
const days = Number.isInteger(rawDays) && rawDays > 0 && rawDays <= 365 ? rawDays : 30;

async function fetchPosts() {
  const channels = await listChannels();
  const out = [];
  const since = new Date(Date.now() - days * 864e5).toISOString();
  for (const ch of channels) {
    let after = null;
    for (let page = 0; page < 5; page++) {
      const d = await gql(`query P($input: PostsInput!, $after: String) {
        posts(input: $input, first: 100, after: $after) { edges { node { id text status sentAt channelService metrics { name value unit } } } pageInfo { hasNextPage endCursor } }
      }`, { input: { organizationId: ch.organizationId, filter: { channelIds: [ch.id], status: ['sent'], dueAt: { start: since, end: new Date().toISOString() } } }, after });
      const p = d.posts || {};
      out.push(...(p.edges || []).map(e => e.node));
      if (!p.pageInfo || !p.pageInfo.hasNextPage) break;
      if (page === 4) console.error(`WARNING: channel ${ch.service} has more than 500 posts in the window; counts are truncated`);
      after = p.pageInfo.endCursor;
    }
  }
  return out;
}

async function fetchTraffic() {
  const rows = await phQuery(`
    SELECT lower(coalesce(session.$entry_utm_source, '')) AS src, lower(coalesce(session.$entry_utm_campaign, '')) AS camp,
           count(DISTINCT $session_id) AS sessions,
           countIf(event = 'rating_submitted') AS signups
    FROM events
    WHERE timestamp > now() - INTERVAL ${days} DAY AND coalesce(session.$entry_utm_medium, '') = 'social' AND ${REAL_USERS_WHERE}
    GROUP BY src, camp LIMIT 10000`);
  return rows.map(r => ({ source: r[0], campaign: r[1], sessions: r[2], signups: r[3] }));
}

(async () => {
  const posts = await fetchPosts();
  const ph = await fetchTraffic();
  const by = L.aggregateByNetwork(posts);
  const tr = L.linkTraffic(posts, ph);
  const v = L.verdicts(by, tr);
  console.log(`Last ${days} days: ${posts.length} sent posts, ${ph.length} utm social source/campaign rows in PostHog`);
  for (const n of Object.keys(v)) {
    const b = by[n] || {}, t = tr[n] || {};
    console.log(`${n}: posts=${b.posts || 0} withMetrics=${b.withMetrics || 0} views=${b.views || 0} median=${b.medianViews || 0} clicks=${b.clicks || 0} | sessions=${t.sessions || 0} ratings=${t.signups || 0} -> ${v[n].label}`);
  }
  const linkedKeys = new Set(posts.map(p => L.extractUtm(p.text)).filter(Boolean).map(u => `${u.source}|${u.campaign}`));
  const unlinked = ph.filter(r => !linkedKeys.has(`${r.source}|${r.campaign}`));
  if (unlinked.length) console.log('PostHog social sources with no matching post:', unlinked.map(r => `${r.source}/${r.campaign}:${r.sessions}`).join(', '));
})().catch(e => { console.error(e.message); process.exit(1); });
