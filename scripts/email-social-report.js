#!/usr/bin/env node
/**
 * email-social-report.js — the weekly social channels email to the owner (BRO-9741).
 *
 * Usage:
 *   node scripts/email-social-report.js --history=<path> [--out=traffic-analysis/social-channels.json]
 *     [--dry-run] [--html-out=file.html] [--subject-prefix="[Preview] "] [--send-to=you@example.com]
 *     [--posts-file=posts.json] [--no-save-history] [--force] [--no-followers]
 *
 * Reads every sent Buffer post of the last 10 weeks (one paged query, the same
 * one scripts/build-social-report.js makes), the autopost ledger (post types),
 * and PostHog for the people each network sent to the site plus Reddit
 * visitors; builds the report (scripts/lib/social-channels-report.js), saves
 * this week's snapshot back to --history (the private repo's
 * analytics/social-history.json in CI) and emails it (social-channels-email.js).
 *
 * --posts-file reads Buffer posts saved earlier (raw Buffer nodes) instead of
 * calling Buffer, for a local preview where the Buffer key is not available.
 *
 * History is written only after a real send to the owner, stamped emailedAt;
 * a later run for the same week (backup cron, redispatch) sends nothing unless
 * --force. Previews (--dry-run, --subject-prefix, --send-to) never save.
 * Refuses to send or save on a truncated or empty Buffer fetch or an
 * unreadable history file.
 *
 * Exit 1 when a send was asked for and Resend did not take it, or on a refusal.
 * Env: BUFFER_API_KEY, POSTHOG_PERSONAL_API_KEY, RESEND_API_KEY, OWNER_EMAIL
 */
require('./lib/cli-help').exitOnHelp(module);
const fs = require('fs');
const path = require('path');
require('./lib/load-env').loadEnv();
const { phQuery, REAL_USERS_WHERE } = require('./lib/posthog-query');
const { buildPostRows } = require('./lib/social-report');
const { buildChannelsReport, markEmailed, NETWORKS, REDDIT_DOMAIN_RE } = require('./lib/social-channels-report');
const { sendSocialChannelsEmail } = require('./lib/social-channels-email');
const { fetchFollowers } = require('./lib/social-followers');

const DAYS = 77; // 9 ET weeks plus a few days' margin
// Monday-start weeks of the session's start date in UTC (the PostHog project clock is not UTC).
const UTC_WEEK = "toString(toStartOfWeek(toDate(toTimeZone(session.$start_timestamp, 'UTC')), 1))";
const PERSON_DAYS = "count(DISTINCT concat(toString(person_id), toString(toDate(toTimeZone(session.$start_timestamp, 'UTC')))))";
const ENTRY_DOMAIN = "coalesce(nullIf(session.$entry_referring_domain, ''), '$direct')";

function parseArgs(argv) {
  return Object.fromEntries(argv.filter((a) => a.startsWith('--')).map((a) => { const i = a.indexOf('='); return i < 0 ? [a.slice(2), true] : [a.slice(2, i), a.slice(i + 1)]; }));
}

async function loadPosts(postsFile, sinceIso) {
  if (postsFile) {
    const raw = JSON.parse(fs.readFileSync(postsFile, 'utf8'));
    const failed = raw.filter((n) => String(n.status).toLowerCase() === 'error').map((n) => ({ id: n.id, dueAt: n.dueAt, service: n.channel && n.channel.service }));
    return { truncated: false, failed, sent: raw.filter((n) => String(n.status).toLowerCase() === 'sent' && n.sentAt && n.sentAt >= sinceIso).map((n) => ({
      id: n.id, text: n.text, sentAt: n.sentAt, externalLink: n.externalLink, service: n.channel && n.channel.service,
      isVideo: (n.assets || []).some((x) => x.__typename === 'VideoAsset'), metrics: n.metrics || [],
    })) };
  }
  const { fetchOrgIds, fetchPosts } = require('./build-social-report');
  const { sent, failed, truncated } = await fetchPosts(await fetchOrgIds(), sinceIso, { maxPages: 30 });
  return { sent, failed: failed || [], truncated };
}

/**
 * People (not pageviews: one reader browsing 140 pages is one person) each
 * network sent to the site per ET week: tagged post links, plus bio-link
 * clicks through /links tagged with the network. Reddit by referrer.
 */
async function loadPeople() {
  // A visit is one person arriving from a source on a day (UTC, by session
  // start), on real-user pageviews, credited by the session's entry UTM tags or
  // referrer. Counting sessions instead let one reader who kept reopening the
  // same tagged X link count as 110 visits over Dec 2-20 (59 of the 59 "X
  // visits" in the week of Nov 30 came from 2 people), so a person counts once
  // a day per source.
  const base = `event = '$pageview' AND timestamp > now() - INTERVAL ${DAYS} DAY AND ${REAL_USERS_WHERE}`;
  // Every link the posting code writes carries utm_medium=social (autopost,
  // brief, roundup and video campaigns alike); the bio page keeps the network tag.
  const social = `(session.$entry_utm_medium = 'social' OR session.$entry_pathname = '/links')
    AND session.$entry_utm_source IN (${NETWORKS.map((n) => `'${n}'`).join(', ')})`;
  const rows = await phQuery(`SELECT ${UTC_WEEK}, session.$entry_utm_source, ${PERSON_DAYS}
    FROM events WHERE ${base} AND ${social} GROUP BY 1, 2 LIMIT 1000`);
  const people = {};
  for (const [week, net, n] of rows) (people[week] ||= {})[net] = Number(n);
  // The total counts a person once a day however many networks they came from,
  // so it can be less than the network rows added up.
  const tot = await phQuery(`SELECT ${UTC_WEEK}, ${PERSON_DAYS} FROM events WHERE ${base} AND ${social} GROUP BY 1 LIMIT 100`);
  const peopleTotal = Object.fromEntries(tot.map(([w, n]) => [w, Number(n)]));
  // Reddit = the domains sourceName() calls Reddit (www/old/new.reddit.com and
  // the app, com.reddit.*), matched in the query so a person on two of them
  // the same day still counts once.
  const red = await phQuery(`SELECT ${UTC_WEEK}, ${PERSON_DAYS} FROM events
    WHERE ${base} AND match(lower(${ENTRY_DOMAIN}), '${REDDIT_DOMAIN_RE}') GROUP BY 1 LIMIT 100`);
  const reddit = Object.fromEntries(red.map(([w, n]) => [w, Number(n)]));
  return { people, peopleTotal, reddit };
}

/**
 * What people did on the site, by where they came from, per UTC week: people
 * who arrived from the automatic posts, from Reddit and from Google, and of
 * them how many viewed 2+ pages that week, were on the site on 2+ days that
 * week, and clicked through to buy tickets that week, counting only from their
 * first visit from that source on. ticket_click events carry no session, so
 * actions are matched by person and week.
 */
async function loadFunnel() {
  // Same networks as loadPeople, so the funnel's people match the Site visits count.
  const nets = NETWORKS.map((n) => `'${n}'`).join(', ');
  const grp = `multiIf((session.$entry_utm_medium = 'social' OR session.$entry_pathname = '/links') AND session.$entry_utm_source IN (${nets}), 'posts',
    match(lower(${ENTRY_DOMAIN}), '${REDDIT_DOMAIN_RE}'), 'reddit', session.$channel_type = 'Organic Search', 'search', '')`;
  const wk = "toStartOfWeek(toDate(toTimeZone(timestamp, 'UTC')), 1)";
  // Actions count only from the person's first visit from that source that week
  // on, so a ticket click before they arrived from a post is not credited to it.
  const rows = await phQuery(`SELECT toString(w), g, count(), countIf(pages >= 2), countIf(days >= 2), countIf(tix > 0) FROM (
      SELECT a.w w, a.g g, a.person_id pid,
        countIf(e.event = '$pageview' AND e.timestamp >= a.t0) pages,
        count(DISTINCT if(e.event = '$pageview' AND e.timestamp >= a.t0, toDate(toTimeZone(e.timestamp, 'UTC')), NULL)) days,
        countIf(e.event = 'ticket_click' AND e.timestamp >= a.t0) tix
      FROM (SELECT ${wk} w, person_id, ${grp} g, min(timestamp) t0 FROM events
            WHERE event = '$pageview' AND timestamp > now() - INTERVAL ${DAYS} DAY AND ${REAL_USERS_WHERE} GROUP BY w, person_id, g HAVING g != '') a
      LEFT JOIN (SELECT ${wk} w, person_id, event, timestamp FROM events
            WHERE event IN ('$pageview', 'ticket_click') AND timestamp > now() - INTERVAL ${DAYS} DAY) e
        ON e.person_id = a.person_id AND e.w = a.w
      GROUP BY a.w, a.g, a.person_id)
    GROUP BY w, g LIMIT 500`);
  const funnel = {};
  for (const [w, g, people, multi, back, buyers] of rows) (funnel[w] ||= {})[g] = { people: Number(people), multi: Number(multi), back: Number(back), buyers: Number(buyers) };
  return funnel;
}

const str = (v) => (typeof v === 'string' ? v : undefined);

/** Write via a temp file and rename, so a crash never leaves half a history file. */
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // The temp file lives outside the repo folder, so a crash can't leave it to be committed.
  const tmp = path.join(require('os').tmpdir(), `social-history-${process.pid}.json`);
  fs.writeFileSync(tmp, text);
  try { fs.renameSync(tmp, file); } catch (e) {
    if (e.code !== 'EXDEV') throw e;
    fs.copyFileSync(tmp, file); fs.unlinkSync(tmp);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // --now=ISO replays an earlier week (dry runs only: a real send is always this week).
  if (str(args.now) && !args['dry-run']) { console.error('::error::--now is for --dry-run previews only'); process.exit(1); }
  const now = str(args.now) ? Date.parse(args.now) : Date.now();
  if (!Number.isFinite(now)) { console.error(`::error::bad --now: ${args.now}`); process.exit(1); }
  const sinceIso = new Date(now - DAYS * 86400000).toISOString();
  const historyPath = str(args.history) || null;
  const preview = !!args['dry-run'] || !!str(args['subject-prefix']) || !!str(args['send-to']);
  const saveHistory = !!historyPath && !args['no-save-history'] && !preview;
  // A real send needs somewhere to record it, or re-runs would send it again.
  if (!preview && !historyPath) throw new Error('a real send needs --history (the send receipt); use --dry-run, --send-to or --subject-prefix for a preview');
  let history = { weeks: {} };
  if (historyPath && fs.existsSync(historyPath)) {
    // A corrupt history must not be replaced by one week: stop and leave it for a person to see.
    try { history = JSON.parse(fs.readFileSync(historyPath, 'utf8')); } catch (e) { throw new Error(`social history at ${historyPath} is unreadable (${e.message}); not sending or overwriting it`); }
  }
  const { sent: bufferPosts, failed, truncated } = await loadPosts(str(args['posts-file']), sinceIso);
  // An incomplete fetch would be stored as a real week and skew every later comparison.
  if (truncated) throw new Error('Buffer returned more posts than the page cap; refusing to send or save a partial week');
  if (!bufferPosts.length) throw new Error(`Buffer returned no sent posts in ${DAYS} days; refusing to send or save (key or API problem?)`);
  let ledger = { posts: [] };
  try { ledger = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'social-autopost-ledger.json'), 'utf8')); } catch (e) { console.log(`::warning::no autopost ledger (${e.message}); post types will read "other"`); }
  let shows = [];
  try { shows = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'shows.json'), 'utf8')); shows = Array.isArray(shows) ? shows : (shows.shows || []); } catch { /* optional: names the show in a video caption */ }
  const metricsById = new Map(bufferPosts.map((p) => [p.id, p.metrics || []]));
  const posts = buildPostRows(bufferPosts, ledger, shows).map((r) => ({ ...r, metrics: metricsById.get(r.id) || [] }));
  const { people, peopleTotal, reddit } = await loadPeople();
  // The funnel is extra detail: a failed query leaves that section out, never the email.
  let funnel = null;
  try { funnel = await loadFunnel(); } catch (e) { console.log(`::warning::site-actions query failed (${e.message}); that section is left out`); }
  // Follower counts are read today, so a replay of an earlier week leaves them out.
  const followers = str(args.now) || args['no-followers'] ? null : await fetchFollowers();
  const { report, history: next } = buildChannelsReport({ posts, people, peopleTotal, reddit, funnel, followers, failed, history, now });
  for (const r of report.followersRejected || []) console.log(`::warning::followers: ${r.network} read ${r.read}, last ${r.last}; dropped as a misread page`);
  console.log(`[social-channels] week of ${report.week}: ${report.posted} posts; ${report.verdict}`);

  const out = str(args.out) || 'traffic-analysis/social-channels.json';
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);

  // A re-run of a week that already went out (backup cron, redispatch) sends nothing.
  if (next.alreadyEmailed && !preview && !args.force) {
    console.log(`[social-channels] week of ${report.week} was already emailed; not sending again`);
    return;
  }
  const res = await sendSocialChannelsEmail(report, {
    to: str(args['send-to']),
    subjectPrefix: str(args['subject-prefix']) || '',
    dryRun: !!args['dry-run'],
    idempotent: !preview,
  });
  if (args['html-out']) {
    // Preview file: the chart inlined so the page opens on its own.
    const html = (res.html || '').replace('cid:social-people', res.png ? `data:image/png;base64,${res.png.toString('base64')}` : '')
      .replace('cid:social-reach', res.reachPng ? `data:image/png;base64,${res.reachPng.toString('base64')}` : '');
    fs.writeFileSync(args['html-out'], `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;padding:16px;background:#fff;">${html}</body>`);
    console.log(`[social-channels] wrote ${args['html-out']}`);
  }
  if (args['dry-run']) { console.log(`[social-channels] DRY RUN: "${res.subject}"`); return; }
  // Resend refuses a reused Idempotency-Key whose body changed (a backup run
  // re-measures): the email already went out, so record it as sent. A
  // concurrent-request conflict means the other send may still fail, so it is
  // not taken as sent; the next run retries.
  const reason = String(res.reason || '');
  if (!res.sent && !preview && (/invalid_idempotent_request/i.test(reason) || (/\b409\b/.test(reason) && !/concurrent/i.test(reason)))) {
    console.log(`[social-channels] Resend says this week was already sent (${res.reason}); recording it`);
    res.sent = true;
  }
  if (!res.sent) { console.error(`::error::social channels email not sent: ${res.reason}`); process.exit(1); }
  console.log(`[social-channels] sent "${res.subject}"`);
  // History is saved only after a real send, stamped, so a re-run neither re-measures nor re-sends.
  if (saveHistory && !preview) {
    // lastReport is the report as sent, for the owner's dashboard between emails (BRO-9749).
    writeAtomic(historyPath, `${JSON.stringify({ ...markEmailed(next, report.week, new Date(now).toISOString()), lastReport: report })}\n`);
    console.log(`[social-channels] saved snapshot for ${report.week} to ${historyPath}`);
  }
}

if (require.main === module) main().catch((e) => { console.error(`::error::social channels email failed: ${e.stack || e.message}`); process.exit(1); });
module.exports = { parseArgs };
