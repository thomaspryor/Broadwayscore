// BRO-9092: revenue attribution uses referral time, not purchase time. Keep
// visitor IDs inside this module; only aggregate rows leave the report API.
const SURFACES = {
  show: 'Show page', showtimes: 'Showtimes', guide: 'Guides', app: 'App (tracked)',
  comparison: 'Comparison', browse: 'Browse',
  lottery: 'Lottery guide', rush: 'Rush guide', 'discount-tickets': 'Discount tickets',
  ios_app: 'iPhone app', no_visitor_id: 'No visitor id', unmatched: 'Unmatched',
  unknown_page_type: 'Unknown page type',
};
const SURFACE_NOTE = 'Impact only, excluding reversed actions. Last ticket_click with the same visitor and platform at or before ReferringDate, including clicks before this report window. iPhone app = Impact clicks the app tagged subId3=ios-app (from 2026-12-10); older app clicks fall under No visitor id. Partnerize is not included.';
const PAGE_SIZE = 1000;
// BRO-9150: the iOS app tags its Impact clicks subId3=ios-app. Its subId1 is
// an app PostHog id with no web ticket_click, so it must not be joined.
const APP_SUB_ID = 'ios-app';
function isAppAction(a) { return String(a.SubId3 || a.subId3 || '').trim() === APP_SUB_ID; }
// Impact's ReferringDate is truncated to whole seconds; PostHog keeps
// milliseconds. A click at 10:50:20.776 is the same referral as 10:50:20.
const REFERRING_SLACK_MS = 999;
const MAX_PAGES = 20;

function activeActions(actions) {
  return actions.filter(a => String(a.State || '').toUpperCase() !== 'REVERSED');
}
function platform(value) { return String(value || '').trim().toLowerCase(); }
function visitor(value) { return String(value || '').trim(); }
function instant(value) {
  if (!value) return NaN;
  // PostHog can return UTC timestamps without an explicit suffix.
  const s = String(value);
  return Date.parse(/[zZ]$|[+-]\d\d:?\d\d$/.test(s) ? s : `${s}Z`);
}
function sqlString(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

function summarizeSurfaces(actions, clicks) {
  const byVisitor = new Map();
  for (const c of clicks) {
    const id = visitor(c.distinct_id);
    const time = instant(c.timestamp);
    if (!id || !Number.isFinite(time)) continue;
    if (!byVisitor.has(id)) byVisitor.set(id, []);
    byVisitor.get(id).push({ ...c, time });
  }
  for (const events of byVisitor.values()) events.sort((a, b) => b.time - a.time);
  const rows = new Map(Object.entries(SURFACES).map(([surface, label]) =>
    [surface, { surface, label, conversions: 0, revenue: 0, commission: 0 }]));
  const active = activeActions(actions);
  for (const a of active) {
    const id = visitor(a.SubId1);
    const app = isAppAction(a);
    let surface = app ? 'ios_app' : id ? 'unmatched' : 'no_visitor_id';
    const ref = instant(a.ReferringDate);
    if (!app && id && platform(a.CampaignName) && Number.isFinite(ref)) {
      const click = (byVisitor.get(id) || []).find(c =>
        platform(c.platform) === platform(a.CampaignName) && c.time <= ref + REFERRING_SLACK_MS);
      if (click) {
        const pageType = String(click.page_type || '').trim().toLowerCase();
        surface = ['show', 'showtimes', 'guide', 'app', 'comparison', 'browse', 'lottery', 'rush', 'discount-tickets'].includes(pageType)
          ? pageType : 'unknown_page_type';
      }
    }
    const row = rows.get(surface);
    row.conversions++;
    row.revenue += parseFloat(a.Amount) || 0;
    row.commission += parseFloat(a.Payout) || 0;
  }
  const totalCommission = [...rows.values()].reduce((sum, r) => sum + r.commission, 0);
  return {
    rows: [...rows.values()].map(r => ({ ...r,
      commissionShare: totalCommission > 0 ? r.commission / totalCommission : null,
    })),
    excludedReversed: actions.length - active.length,
  };
}

async function fetchSurfaceBreakdown(actions, request) {
  const eligible = activeActions(actions).filter(a => !isAppAction(a) && visitor(a.SubId1) &&
    platform(a.CampaignName) && Number.isFinite(instant(a.ReferringDate)));
  if (!eligible.length) return summarizeSurfaces(actions, []);
  const key = process.env.POSTHOG_PERSONAL_API_KEY;
  const project = process.env.POSTHOG_PROJECT_ID;
  if (!key || !project) throw new Error('PostHog surface attribution: missing credentials');
  const ids = [...new Set(eligible.map(a => visitor(a.SubId1)))];
  const end = new Date(Math.max(...eligible.map(a => instant(a.ReferringDate))) + REFERRING_SLACK_MS).toISOString();
  const clicks = [];
  // No lower date bound: an order this week can originate from an older click.
  // No Real Users filter: every booked Impact action needs an attribution,
  // including a purchaser excluded from the traffic-only funnel metrics.
  // Keyset paging (BRO-9092 follow-up): PostHog refuses OFFSET on queries made
  // with a personal API key (HTTP 400), so page on (timestamp, uuid) instead.
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const ts = cursor && `toDateTime64(${sqlString(cursor.timestamp)}, 6, 'UTC')`;
    const after = cursor
      ? `\n        AND (timestamp < ${ts} OR (timestamp = ${ts} AND toString(uuid) < ${sqlString(cursor.uuid)}))`
      : '';
    const query = `SELECT distinct_id, properties.platform, timestamp, properties.page_type, toString(uuid)
      FROM events WHERE event = 'ticket_click'
        AND distinct_id IN (${ids.map(sqlString).join(',')})
        AND timestamp <= toDateTime64('${end}', 6, 'UTC')${after}
      ORDER BY timestamp DESC, toString(uuid) DESC
      LIMIT ${PAGE_SIZE}`;
    const { ok, status, data } = await request(`https://us.posthog.com/api/projects/${project}/query/`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
    });
    if (!ok) throw new Error(`PostHog surface attribution: HTTP ${status}`);
    if (!Array.isArray(data?.results) || data.error || data.query_status?.complete === false) {
      throw new Error('PostHog surface attribution: incomplete query result');
    }
    for (const row of data.results) {
      if (!Array.isArray(row) || row.length !== 5) throw new Error('PostHog surface attribution: invalid query row');
      const [distinct_id, platform, timestamp, page_type, uuid] = row;
      clicks.push({ distinct_id, platform, timestamp, page_type });
      cursor = { timestamp, uuid };
    }
    if (data.results.length < PAGE_SIZE) return summarizeSurfaces(actions, clicks);
  }
  // Never present a truncated history as a complete attribution report.
  throw new Error('PostHog surface attribution: click history exceeds pagination limit');
}

function formatSurfaceText(breakdown, formatUsd) {
  if (!breakdown) return '';
  if (breakdown.unavailable) return '\nBy site surface: UNAVAILABLE (Impact or PostHog attribution data missing).';
  return ['\nBy site surface (Impact, non-reversed)',
    'Surface | Orders | Attributed sales | Commission | Commission share',
    ...breakdown.rows.map(r => `${r.label} | ${r.conversions} | ${formatUsd(r.revenue)} | ${formatUsd(r.commission)} | ${r.commissionShare == null ? 'n/a' : `${(r.commissionShare * 100).toFixed(1)}%`}`),
    `${SURFACE_NOTE} Excluded reversed actions: ${breakdown.excludedReversed}.`,
  ].join('\n');
}

module.exports = { summarizeSurfaces, fetchSurfaceBreakdown, formatSurfaceText, SURFACE_NOTE, isAppAction, APP_SUB_ID };
