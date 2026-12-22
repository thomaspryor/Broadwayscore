/**
 * social-channels-email.js — render and send the weekly social channels email (BRO-9741).
 *
 * Input: the report from scripts/lib/social-channels-report.js. Owner-only,
 * transactional send to OWNER_EMAIL (never a broadcast, CLAUDE.md rule 17).
 * Read on a phone: tiles wrap two across, one chart, one short table, no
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

/** "Normal: 140 to 4,500" / "Too few to call a change" / coloured "+19%, above normal". */
function judgeLine(j) {
  if (!j || j.verdict === 'too-few') return { text: j && j.mean != null ? `Too few to call a change (usual ${fmt(j.mean)})` : 'Not enough weeks yet to judge', color: GREY };
  if (j.verdict === 'up') return { text: `Above normal: usual ${fmt(j.mean)}, normal swing up to ${fmt(j.high)}`, color: GREEN };
  if (j.verdict === 'down') return { text: `Below normal: usual ${fmt(j.mean)}, normal swing down to ${fmt(j.low)}`, color: RED };
  return { text: `Usual ${fmt(j.mean)}; anything from ${fmt(j.low)} to ${fmt(j.high)} is normal swing`, color: GREY };
}

function tile(label, value, j, note) {
  const l = judgeLine(j);
  return `<div style="display:inline-block;box-sizing:border-box;width:48%;min-width:150px;min-height:104px;margin:0 2% 8px 0;padding:10px 12px;border:1px solid #e5e7eb;border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.35;">`
    + `<div style="font-size:14px;color:${GREY};">${escapeHtml(label)}</div>`
    + `<div style="font-size:26px;font-weight:700;color:#111827;margin:2px 0;">${escapeHtml(value)}</div>`
    + `<div style="font-size:14px;color:${l.color};${l.color !== GREY ? 'font-weight:600;' : ''}">${escapeHtml(l.text)}</div>`
    + (note ? `<div style="font-size:14px;color:${GREY};">${escapeHtml(note)}</div>` : '')
    + '</div>';
}

function cell(text, { color = '#111827', bold = false, align = 'right' } = {}) {
  return `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;text-align:${align};font-size:14px;color:${color};${bold ? 'font-weight:600;' : ''}">${escapeHtml(text)}</td>`;
}
const verdictColor = (j) => (j && j.verdict === 'up' ? GREEN : j && j.verdict === 'down' ? RED : '#111827');

/** One row per network: this week, with its typical week beside it. */
function networkTable(networks) {
  const head = ['Network', 'Posts', 'Reach', 'Likes', 'To site'].map((h, i) => `<th style="padding:6px 4px;border-bottom:2px solid #e5e7eb;text-align:${i ? 'right' : 'left'};font-size:14px;color:${GREY};font-weight:600;">${h}</th>`).join('');
  const rows = networks.map((r) => {
    const sub = (v) => `<div style="font-size:14px;color:${GREY};font-weight:400;">${escapeHtml(v)}</div>`;
    const td = (main, typical, j) => `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;text-align:right;font-size:14px;color:${verdictColor(j)};${j && ['up', 'down'].includes(j.verdict) ? 'font-weight:600;' : ''}">${escapeHtml(main)}${sub(typical)}</td>`;
    const n = r.normal;
    const avgReach = r.reachJudge && r.reachJudge.mean != null ? r.reachJudge.mean : null;
    return `<tr><td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;font-weight:600;"><span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${NET_COLORS[r.network] || GREY};margin-right:6px;"></span>${escapeHtml(r.name)}</td>`
      + td(String(r.posts), `usual ${n.postsPerWeek == null ? 'n/a' : n.postsPerWeek.toFixed(0)}`)
      + td(r.reach == null ? 'n/a' : fmt(r.reach), r.reach == null ? 'not reported' : `usual ${fmt(avgReach)}`, r.reachJudge)
      + td(fmt(r.likes), r.likeRate == null || !r.likes ? '' : `${pct(r.likeRate)} of reach`, r.likesJudge)
      + td(fmt(r.people), `usual ${n.peoplePerWeek == null ? 'n/a' : n.peoplePerWeek.toFixed(n.peoplePerWeek < 10 ? 1 : 0)}`, r.peopleJudge)
      + '</tr>';
  }).join('');
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:4px 0 4px;"><tr>${head}</tr>${rows}</table>`
    + `<p style="margin:4px 0 0;font-size:14px;color:${GREY};">Grey numbers under each figure are that network's typical week over the last 8. Reach is views (impressions on X and Facebook). Likes counts every like, comment, share, repost and save.</p>`;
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
    options: {
      plugins: { title: { display: true, text: 'People sent to the site by automatic posts, per week', font: { size: 18 } }, legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 16 } } } },
      scales: { x: { stacked: true, ticks: { font: { size: 15 } } }, y: { stacked: true, beginAtZero: true, ticks: { precision: 0, font: { size: 15 } } } },
    },
  };
}

/** The whole email body. images: {people: src} (cid: or data: URL) when rendered. */
function buildHtml(report, { images = {} } = {}) {
  const t = report.tiles;
  const parts = [];
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Your social channels, week of ${escapeHtml(shortDate(report.week))}</h1>`);
    parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(report.verdict)}</strong> ${report.posted} posts went out (usual ${report.postedNormal == null ? 'n/a' : Math.round(report.postedNormal)}).</p>`);
  parts.push('<div style="font-size:0;margin:4px 0 8px;">'
    + tile('Views and impressions', fmt(t.reach.value), t.reach, 'All networks but Bluesky')
    + tile('Likes, comments, shares', fmt(t.likes.value), t.likes)
    + tile('Sent to the site', fmt(t.people.value), t.people, 'People, from automatic posts')
    + tile('From Reddit', fmt(t.reddit.value), t.reddit, 'People from any Reddit link, mostly your own posts')
    + '</div>');
  if (images.people) parts.push(`<p style="margin:8px 0;"><img src="${attr(images.people)}" alt="People sent to the site by automatic posts, per week" width="600" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);

  if (report.standouts.length) {
    parts.push(`${H2}Posts that beat their network's normal</h2>`);
    parts.push(report.standouts.map((s) => `<p style="margin:6px 0;font-size:15px;"><strong>${escapeHtml(NETWORK_NAMES[s.service])}:</strong> ${s.link ? `<a href="${attr(s.link)}" style="color:#2563eb;">${escapeHtml(s.title)}</a>` : escapeHtml(s.title)}<br><span style="color:${GREEN};font-weight:600;">${fmt(s.reach)} reached, ${s.times.toFixed(1)}x a typical ${escapeHtml(NETWORK_NAMES[s.service])} post</span> <span style="color:${GREY};">(typical ${fmt(s.typical)}, from ${s.baseline} posts)</span></p>`).join(''));
  }

  parts.push(`${H2}By network</h2>`);
  parts.push(networkTable(report.networks));

  // Slow-moving 8-week calls go in the first email of each month only, so they don't repeat weekly.
  const decisions = report.monthly ? report.decisions.filter((d) => d.kind !== 'standout') : [];
  if (decisions.length) {
    parts.push(`${H2}Worth deciding</h2>`);
    parts.push(`<ul style="margin:0;padding-left:20px;font-size:15px;">${decisions.map((d) => `<li style="margin:6px 0;">${escapeHtml(d.text)}</li>`).join('')}</ul>`);
  }

  const notes = [
    'Buffer does not report follower counts for any network, so follower growth is not in this email. Instagram is the only network that reports new follows from a post.',
    'Bluesky reports no views, so it has no reach number.',
    'TikTok, YouTube and Instagram posts carry no link, so site visits from them are only people who tapped the link in the profile.',
    'Sent to the site counts each person once a week; a network row counts the people that network sent, so rows can add up to more than the total.',
    'Reddit counts everyone who came from a Reddit link, which is mostly your own posting outside Buffer. It is shown on its own and not compared with the automatic posts.',
  ];
  if (report.realWeeks < report.minRealWeeks) notes.unshift(`Earlier weeks were rebuilt from today's totals, which flatters them a little, so a drop in reach or likes is not flagged until ${report.minRealWeeks} weeks have been measured the same way (${report.realWeeks} so far).`);
  parts.push(`${H2}What these numbers can't tell you</h2><ul style="margin:0;padding-left:20px;font-size:14px;color:${GREY};">${notes.map((n) => `<li style="margin:4px 0;">${escapeHtml(n)}</li>`).join('')}</ul>`);
  const body = `<div style="font-family:${FONT};font-size:15px;line-height:1.5;color:#111827;max-width:640px;">${parts.join('')}</div>`;
  return require('./email-type-floor').enforceTypeFloor(body);
}

function buildSubject(report) {
  const head = report.verdict.startsWith('Nothing') ? 'a normal week' : 'something stood out';
  return `Your social channels, week of ${shortDate(report.week)}: ${head}`;
}

/** Render, then send to the owner (or `to`) through the shared owner sender. dryRun returns the html instead. */
async function sendSocialChannelsEmail(report, { to, subjectPrefix = '', dryRun = false, fetchImpl, idempotent = true } = {}) {
  const png = await renderChartPng(peopleChart(report), { width: 600, height: 300, ...(fetchImpl ? { fetchImpl } : {}) });
  const attachments = png ? [{ filename: 'social-people.png', content: png.toString('base64'), content_id: 'social-people' }] : [];
  const subject = `${subjectPrefix}${buildSubject(report)}`;
  const html = buildHtml(report, { images: png ? { people: 'cid:social-people' } : {} });
  const owner = to || process.env.OWNER_EMAIL;
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html, png };
  if (!process.env.RESEND_API_KEY || !owner) return { sent: false, reason: 'RESEND_API_KEY or OWNER_EMAIL not set', html, png };
  try {
    // Real sends share one key per week (Resend drops a repeat within 24h); previews get a unique one.
    const { id } = await sendOwnerEmail({ fromName: FROM_NAME, subject, html, attachments, to: owner, keyPrefix: 'social-channels', weekKey: report.week, payloadHash: idempotent ? '' : String(Date.now()) });
    return { sent: true, id, subject, to: owner, html, png };
  } catch (e) {
    return { sent: false, reason: `Resend API error: ${e.message}`, html, png };
  }
}

module.exports = { buildHtml, buildSubject, peopleChart, judgeLine, sendSocialChannelsEmail };
