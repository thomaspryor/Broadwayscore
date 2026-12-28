/**
 * social-channels-email.js — render and send the weekly social channels email (BRO-9741).
 *
 * Input: the report from scripts/lib/social-channels-report.js. Owner-only,
 * transactional send to OWNER_EMAIL (never a broadcast, CLAUDE.md rule 17).
 * Read on a phone: tiles two across, short tables, two charts, no
 * prose that repeats a number already shown.
 *
 * Colour is used only for a verdict that cleared the insight gate (outside
 * the channel's normal range); everything else stays grey.
 */
const { escapeHtml, FONT } = require('./email-templates');
const { sendOwnerEmail } = require('./owner-email-send');
const { renderChartPng } = require('./traffic-report-email');
const { fmt, NETWORK_NAMES } = require('./social-channels-report');

const FROM_NAME = 'BWSC Social';
const GREEN = '#047857';
const RED = '#b91c1c';
const GREY = '#6b7280';
const NET_COLORS = { twitter: '#111827', threads: '#9ca3af', bluesky: '#2563eb', facebook: '#f59e0b', instagram: '#db2777', tiktok: '#0d9488', youtube: '#dc2626' };

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const attr = (v) => escapeHtml(v).replace(/"/g, '&quot;');
const shortDate = (ymd) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const pct = (x) => (x == null ? 'n/a' : `${(x * 100).toFixed(x < 0.01 ? 1 : 0)}%`);

/** "Normal week (usual 2,300)" / coloured "Above normal (usual 2,300)". Never a range. */
function judgeLine(j) {
  const usual = j && j.mean != null ? ` (usual ${fmt(j.mean)})` : '';
  if (!j || j.verdict === 'too-few') return { text: j && j.mean != null ? `Too few to judge${usual}` : 'Not enough weeks yet to judge', color: GREY };
  if (j.verdict === 'up') return { text: `Above normal${usual}`, color: GREEN };
  if (j.verdict === 'down') return { text: `Below normal${usual}`, color: RED };
  return { text: `Normal week${usual}`, color: GREY };
}

/** The engagement-rate tile's line: verdict words with the usual rate. */
function rateNote(r) {
  if (!r || r.usual == null) return '';
  const usual = ` (usual ${per100(r.usual)}%)`;
  if (r.verdict === 'up') return { text: `Above normal${usual}`, color: GREEN };
  if (r.verdict === 'down') return { text: `Below normal${usual}`, color: RED };
  if (r.verdict === 'normal') return { text: `Normal week${usual}`, color: GREY };
  return { text: `Usual ${per100(r.usual)}%`, color: GREY };
}

function tile(label, value, j, note) {
  const l = j ? judgeLine(j) : note && typeof note === 'object' ? note : { text: note || '', color: GREY };
  return `<div style="display:inline-block;box-sizing:border-box;width:48%;margin:0 2% 8px 0;padding:10px 8px;border:1px solid #e5e7eb;border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.3;">`
    + `<div style="font-size:14px;color:${GREY};">${escapeHtml(label)}</div>`
    + `<div style="font-size:24px;font-weight:700;color:#111827;margin:2px 0;">${escapeHtml(value)}</div>`
    + `<div style="font-size:14px;line-height:1.3;min-height:3.9em;color:${l.color};${l.color !== GREY ? 'font-weight:600;' : ''}">${escapeHtml(l.text)}</div>`
    + '</div>';
}

const NO_LINK = ['tiktok', 'youtube', 'instagram'];
const verdictColor = (j) => (j && j.verdict === 'up' ? GREEN : j && j.verdict === 'down' ? RED : '#111827');
const per100 = (x) => (x == null ? '–' : (x * 100).toFixed(x * 100 < 10 ? 1 : 0));
const dot = (n) => `<span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${NET_COLORS[n] || GREY};margin-right:6px;"></span>`;

/** A table, one line per cell. cols: [{h, right}], rows: [[{text, color, bold, html}]]. */
function table(cols, rows) {
  const th = cols.map((c) => `<th style="padding:6px 4px;border-bottom:2px solid #e5e7eb;text-align:${c.right ? 'right' : 'left'};font-size:14px;color:${GREY};font-weight:600;white-space:nowrap;">${escapeHtml(c.h)}</th>`).join('');
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;text-align:${cols[i].right ? 'right' : 'left'};font-size:14px;${cols[i].wrap ? '' : 'white-space:nowrap;'}color:${c.color || '#111827'};${c.bold ? 'font-weight:600;' : ''}">${c.html || escapeHtml(c.text == null ? '–' : String(c.text))}</td>`).join('')}</tr>`).join('');
  return `<table role="presentation" style="width:98%;border-collapse:collapse;margin:4px 0 4px;"><tr>${th}</tr>${body}</table>`;
}
const judged = (text, j) => ({ text, color: verdictColor(j), bold: !!(j && ['up', 'down'].includes(j.verdict)) });
const netCell = (r) => ({ html: `${dot(r.network)}${escapeHtml(r.name)}`, bold: true });

/** Reach per network: audience, how much went out, how far it travelled. */
function reachTable(report) {
  const fol = Object.fromEntries((report.audience || []).map((a) => [a.network, a]));
  return table([{ h: 'Network' }, { h: 'Followers', right: true }, { h: 'Posts', right: true }, { h: 'Views', right: true }, { h: 'Usual', right: true }],
    report.networks.map((r) => {
      const a = fol[r.network];
      const f = a && a.followers != null ? `${fmt(a.followers)}${a.change ? ` (${a.change > 0 ? '+' : ''}${a.change})` : ''}` : '–';
      // A carried reading (the page did not answer this week) is greyed.
      return [netCell(r), { text: f, color: a && a.followers != null && !a.carried ? '#111827' : GREY }, { text: r.posts },
        r.reach == null ? { text: '–', color: GREY } : judged(fmt(r.reach), r.reachJudge),
        { text: r.reach == null || !r.reachJudge || r.reachJudge.mean == null ? '–' : fmt(r.reachJudge.mean), color: GREY }];
    }));
}

/** Response per network: engagement rate against its own usual, link clicks, site visits. */
function responseTable(report) {
  return table([{ h: 'Network' }, { h: 'Engagement', right: true }, { h: 'Usual', right: true }, { h: 'Clicks', right: true }, { h: 'Visits', right: true }],
    report.networks.map((r) => [netCell(r),
      { text: r.likeRate == null ? '–' : `${per100(r.likeRate)}%` },
      { text: r.normal.likeRate == null ? '–' : `${per100(r.normal.likeRate)}%`, color: GREY },
      { text: r.clicks == null ? '–' : fmt(r.clicks), color: r.clicks == null ? GREY : '#111827' },
      // Video networks' posts carry no link, so a zero there is not a result.
      !r.people && NO_LINK.includes(r.network) ? { text: '–', color: GREY } : judged(fmt(r.people), r.peopleJudge)]));
}

const arrow = (t) => (t === 'up' ? ' ↑' : t === 'down' ? ' ↓' : '');
const trendColor = (t) => (t === 'up' ? GREEN : t === 'down' ? RED : '#111827');

/** Views → engagement → link clicks → site visits → ticket clicks, this week. */
function funnelStrip(report) {
  const posts = (report.funnel || []).find((f) => f.group === 'posts');
  const steps = [
    ['Views', fmt(report.tiles.reach.value), report.tiles.reach],
    ['Reactions', fmt(report.tiles.likes.value), report.tiles.likes],
    ['Clicks', report.clicks ? fmt(report.clicks) : '0'],
    ['Visits', fmt(report.tiles.people.value), report.tiles.people],
    ['Tickets', posts ? fmt(posts.week.buyers) : '–'],
  ];
  // Stat boxes, not a table: each holds a number over its label. A count that
  // cleared the noise gate is coloured, as in the tiles.
  const box = ([label, v, j], i) => `<div style="display:inline-block;box-sizing:border-box;width:20%;padding:6px 2px;text-align:center;vertical-align:top;${i ? 'border-left:1px solid #e5e7eb;' : ''}">`
    + `<div style="font-size:18px;font-weight:700;color:${verdictColor(j)};">${escapeHtml(v)}</div><div style="font-size:12px;color:${GREY};line-height:1.2;white-space:nowrap;">${escapeHtml(label)}</div></div>`;
  return `<div style="font-size:0;margin:4px 0 2px;width:98%;box-sizing:border-box;background:#f9fafb;border:1px solid #e5e7eb;border-radius:6px;">${steps.map(box).join('')}</div>`;
}

/** Chart.js config: views by network, by week. */
function reachChart(report) {
  // From the first week with views on, so a quiet week in between shows as a zero bar.
  const first = report.series.reach.findIndex((w) => Object.values(w.byNetwork || {}).some((v) => v > 0));
  const weeks = first < 0 ? [] : report.series.reach.slice(first);
  const nets = Object.keys(NETWORK_NAMES).filter((n) => weeks.some((w) => (w.byNetwork || {})[n] > 0));
  return {
    type: 'bar',
    data: { labels: weeks.map((w) => shortDate(w.week)), datasets: nets.map((n) => ({ label: NETWORK_NAMES[n], data: weeks.map((w) => w.byNetwork[n] || 0), backgroundColor: NET_COLORS[n] })) },
    options: {
      title: { display: true, text: 'Views per week, by network', fontSize: 16 },
      layout: { padding: 4 },
      legend: { position: 'bottom', labels: { boxWidth: 12, fontSize: 14 } },
      scales: { xAxes: [{ stacked: true, ticks: { fontSize: 13 }, gridLines: { display: false } }], yAxes: [{ stacked: true, ticks: { beginAtZero: true, precision: 0, fontSize: 13 } }] },
    },
  };
}

/** Chart.js config: people the automatic posts sent to the site, by week and network. */
function peopleChart(report) {
  const nets = Object.keys(NETWORK_NAMES).filter((n) => report.series.people.some((w) => w.byNetwork[n] > 0));
  const first = report.series.people.findIndex((w) => Object.values(w.byNetwork).some((v) => v > 0));
  const weeks = report.series.people.slice(Math.max(0, first));
  return {
    type: 'bar',
    data: {
      labels: weeks.map((w) => shortDate(w.week)),
      datasets: nets.map((n) => ({ label: NETWORK_NAMES[n], data: weeks.map((w) => w.byNetwork[n] || 0), backgroundColor: NET_COLORS[n] })),
    },
    // QuickChart renders Chart.js 2 by default (renderChartPng sends no version), so v2 option names.
    options: {
      title: { display: true, text: 'Site visits from automatic posts, per week', fontSize: 16 },
      layout: { padding: 4 },
      legend: { position: 'bottom', labels: { boxWidth: 12, fontSize: 14 } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 13 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { beginAtZero: true, precision: 0, fontSize: 13 } }],
      },
    },
  };
}

const img = (src, alt) => (src ? `<p style="margin:12px 0 8px;"><img src="${attr(src)}" alt="${attr(alt)}" width="600" style="max-width:98%;height:auto;border:1px solid #e5e7eb;border-radius:6px;box-sizing:border-box;"></p>` : '');
const FUNNEL_NAMES = { posts: 'Auto posts', reddit: 'Reddit', search: 'Google' };
/** A share of people, or the bare count when too few people to give a share (under 20). */
const share = (n, of) => (of < 20 ? `${n} of ${of}` : `${Math.round((n / of) * 100)}%`);

/** The whole email body. images: {people, reach: src} (cid: or data: URL) when rendered. */
function buildHtml(report, { images = {} } = {}) {
  const t = report.tiles;
  const parts = [];
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Your social channels, week of ${escapeHtml(shortDate(report.week))}</h1>`);
  const failed = (report.failed || []).length ? ` ${report.failed.length} failed to post (${[...new Set(report.failed.map((f) => f.name))].join(', ')}).` : '';
  parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(report.verdict)}</strong> ${report.silent ? '' : `${report.posted} posts went out (usual ${report.postedNormal == null ? 'n/a' : Math.round(report.postedNormal)}).`}${escapeHtml(failed)}</p>`);

  // Scorecard: audience, reach, engagement, site visits.
  const fc = report.followersChange;
  const missing = (report.followersMissing || []).length ? `; ${report.followersMissing.join(' and ')} unreadable` : '';
  const counted = (report.audience || []).filter((x) => x.followers != null).map((x) => x.name).join(', ');
  const folNote = report.followersKnown ? `${counted} only${fc == null ? '' : `, ${fc >= 0 ? '+' : ''}${fc} this week${report.followersUsual != null ? ` (usual ${report.followersUsual >= 0 ? '+' : ''}${Math.round(report.followersUsual)})` : ''}`}${missing}` : 'Not readable this week';
  parts.push('<div style="font-size:0;margin:4px 0 4px;">'
    + tile('Followers', report.followersKnown ? fmt(report.followersTotal) : '–', null, folNote)
    + tile('Views', fmt(t.reach.value), t.reach)
    + tile('Engagement rate', t.rate && t.rate.value != null ? `${per100(t.rate.value)}%` : '–', null, rateNote(t.rate))
    + tile('Site visits from posts', fmt(t.people.value), t.people)
    + '</div>');

  parts.push(`${H2}From post to ticket</h2>`);
  parts.push(funnelStrip(report));
  const rj = judgeLine(t.reddit);
  parts.push(`<p style="margin:8px 0;font-size:15px;">Reddit, your own posts, sent <strong>${fmt(t.reddit.value)}</strong> visits on top: <span style="color:${rj.color};">${escapeHtml(rj.text.charAt(0).toLowerCase() + rj.text.slice(1))}</span>.</p>`);

  // Best posts every week, each against its own network's typical post; a
  // breakout (STANDOUT_X its typical post) is in green, and what the breakouts
  // share sits under the table.
  if ((report.topPosts || []).length) {
    parts.push(`${H2}Best posts this week</h2>`);
    const title = (p) => (p.title.length > 30 ? `${p.title.slice(0, 29)}…` : p.title);
    parts.push(table([{ h: 'Post', wrap: true }, { h: 'Network' }, { h: 'Views', right: true }, { h: 'vs typical', right: true }],
      report.topPosts.map((p) => [{ html: p.link ? `<a href="${attr(p.link)}" style="color:#2563eb;">${escapeHtml(title(p))}</a>` : escapeHtml(title(p)) }, { html: `${dot(p.network)}${escapeHtml(p.name)}` }, { text: fmt(p.reach) },
        { text: `${p.times.toFixed(1)}x`, color: p.breakout ? GREEN : GREY, bold: p.breakout }])));
    if (report.standoutPattern) parts.push(`<p style="margin:8px 0;width:98%;box-sizing:border-box;font-size:15px;padding:8px 10px;background:#f0fdf4;border-radius:6px;">${escapeHtml(report.standoutPattern)}</p>`);
  }

  parts.push(`${H2}By network</h2>`);
  parts.push(reachTable(report));
  parts.push(responseTable(report));
  parts.push(img(images.reach, 'Views per week, by network'));
  parts.push(img(images.people, 'Site visits from automatic posts, per week'));

  if ((report.types || []).length) {
    parts.push(`${H2}What kind of post works</h2>`);
    parts.push(`<p style="margin:0 0 4px;font-size:14px;color:${GREY};">Last 8 weeks. Views against other posts on the same network (– where a type is all a network posts). ↑ or ↓: beating the network more or less often in the latest ${report.trendWeeks || 4} weeks than in the ${report.trendWeeks || 4} before, by more than chance.</p>`);
    parts.push(table([{ h: 'Type', wrap: true }, { h: 'Posts', right: true }, { h: 'Views', right: true }, { h: 'Engagement', right: true }],
      report.types.map((x) => [{ text: x.name }, { text: x.posts },
        { text: x.index == null ? '–' : `${x.index.toFixed(1)}x${arrow(x.trend)}`, color: x.strong ? GREEN : x.weak ? RED : '#111827', bold: x.strong || x.weak },
        { text: x.likeRate == null ? '–' : `${per100(x.likeRate)}%` }])));
  }

  const video = (report.video || []).filter((v) => v.watch != null);
  if (video.length) {
    parts.push(`<p style="margin:12px 0 4px;font-size:15px;"><strong>Watch time.</strong> ${video.map((v) => `A typical ${escapeHtml(v.name)} video was watched for ${v.watch.toFixed(1)} seconds${v.usual != null ? ` (usual ${v.usual.toFixed(1)})` : ''}`).join('. ')}.</p>`);
  }

  const fun = (report.funnel || []).filter((f) => f.eight.people > 0);
  if (fun.length) {
    parts.push(`${H2}What visitors did on the site</h2>`);
    parts.push(`<p style="margin:0 0 4px;font-size:14px;color:${GREY};">People this week (each counted once, so fewer than visits) against a usual week, then what share of them did each thing over the last 8 weeks (back: returned another day). ↑ or ↓: the latest half of those weeks moved against the half before by more than chance. Reddit is your own posting; Google is the site's main source.</p>`);
    const trendCell = (f, k) => ({ text: `${share(f.eight[k], f.eight.people)}${arrow((f.trend || {})[k])}`, color: trendColor((f.trend || {})[k]) });
    parts.push(table([{ h: 'From', wrap: true }, { h: 'Week', right: true }, { h: 'Usual', right: true }, { h: '2+ pages', right: true }, { h: 'Back', right: true }, { h: 'Tickets', right: true }],
      fun.map((f) => [{ text: FUNNEL_NAMES[f.group], bold: f.group === 'posts' }, judged(fmt(f.week.people), f.peopleJudge), { text: f.usual == null ? '–' : fmt(f.usual), color: GREY }, trendCell(f, 'multi'), trendCell(f, 'back'), trendCell(f, 'buyers')])));
  }

  // What to try next: only calls that cleared a test; the slow 8-week calls
  // join in the first email of each month so they don't repeat weekly.
  const next = report.nextSteps || [];
  parts.push(`${H2}What to try next</h2>`);
  parts.push(next.length
    ? `<ul style="margin:0;padding-left:20px;font-size:15px;">${next.map((t) => `<li style="margin:6px 0;">${escapeHtml(t)}</li>`).join('')}</ul>`
    : `<p style="margin:0;font-size:15px;">Nothing cleared the bar for a change this week, so keep the current mix. One good post or one odd week proves little.</p>`);

  parts.push(require('./ceo-dashboard/email').button('social'));

  const held = report.realWeeks < report.minRealWeeks ? ` Falls are flagged once ${report.minRealWeeks} weeks are measured the same way, ${report.minRealWeeks - report.realWeeks} more weekly email${report.minRealWeeks - report.realWeeks === 1 ? '' : 's'} from now.` : '';
  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">Usual is the average week over the last 8. Green or red means beyond normal variation; plain means a normal week. A rate counts as above normal only far outside earlier weeks. Reactions are likes, comments and shares; engagement is reactions per view, on posts that report views (so not Bluesky). Clicks are what X and Facebook report; visits are what the site saw, bio links included. Views are impressions on X and Facebook; Bluesky reports none. Followers are read from public profiles (grey: an older reading when a page did not answer); Threads, Facebook and X don't show one. A visit counts a person once a day; tickets means clicked through to buy.${held}</p>`);
  const body = `<div style="font-family:${FONT};font-size:15px;line-height:1.5;color:#111827;max-width:640px;">${parts.join('')}</div>`;
  return require('./email-type-floor').enforceTypeFloor(body);
}

function buildSubject(report) {
  const head = report.silent ? 'no posts went out' : report.verdict.startsWith('Nothing') ? 'a normal week' : 'something stood out';
  return `Your social channels, week of ${shortDate(report.week)}: ${head}`;
}

/** Render, then send to the owner (or `to`) through the shared owner sender. dryRun returns the html instead. */
async function sendSocialChannelsEmail(report, { to, subjectPrefix = '', dryRun = false, fetchImpl, idempotent = true } = {}) {
  const opts = { width: 600, height: 300, ...(fetchImpl ? { fetchImpl } : {}) };
  const png = await renderChartPng(peopleChart(report), opts);
  const reachPng = await renderChartPng(reachChart(report), opts);
  const attachments = [
    ...(png ? [{ filename: 'social-people.png', content: png.toString('base64'), content_id: 'social-people' }] : []),
    ...(reachPng ? [{ filename: 'social-reach.png', content: reachPng.toString('base64'), content_id: 'social-reach' }] : []),
  ];
  const subject = `${subjectPrefix}${buildSubject(report)}`;
  const html = buildHtml(report, { images: { ...(png ? { people: 'cid:social-people' } : {}), ...(reachPng ? { reach: 'cid:social-reach' } : {}) } });
  const owner = to || process.env.OWNER_EMAIL;
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html, png, reachPng };
  if (!process.env.RESEND_API_KEY || !owner) return { sent: false, reason: 'RESEND_API_KEY or OWNER_EMAIL not set', html, png, reachPng };
  try {
    // Real sends share one key per week (Resend drops a repeat within 24h); previews get a unique one.
    const { id } = await sendOwnerEmail({ fromName: FROM_NAME, subject, html, attachments, to: owner, keyPrefix: 'social-channels', weekKey: report.week, payloadHash: idempotent ? '' : String(Date.now()) });
    return { sent: true, id, subject, to: owner, html, png, reachPng };
  } catch (e) {
    return { sent: false, reason: `Resend API error: ${e.message}`, html, png, reachPng };
  }
}

module.exports = { buildHtml, buildSubject, peopleChart, reachChart, judgeLine, sendSocialChannelsEmail };
