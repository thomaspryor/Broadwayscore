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

/** "Normal week (usual 2,300)" / coloured "Above normal (usual 2,300)". Never a range. */
function judgeLine(j) {
  const usual = j && j.mean != null ? ` (usual ${fmt(j.mean)})` : '';
  if (!j || j.verdict === 'too-few') return { text: j && j.mean != null ? `Too few to judge${usual}` : 'Not enough weeks yet to judge', color: GREY };
  if (j.verdict === 'up') return { text: `Above normal${usual}`, color: GREEN };
  if (j.verdict === 'down') return { text: `Below normal${usual}`, color: RED };
  return { text: `Normal week${usual}`, color: GREY };
}

function tile(label, value, j) {
  const l = judgeLine(j);
  return `<div style="display:inline-block;box-sizing:border-box;width:32%;margin:0 1.3% 8px 0;padding:10px 8px;border:1px solid #e5e7eb;border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.3;">`
    + `<div style="font-size:14px;color:${GREY};">${escapeHtml(label)}</div>`
    + `<div style="font-size:24px;font-weight:700;color:#111827;margin:2px 0;">${escapeHtml(value)}</div>`
    + `<div style="font-size:14px;color:${l.color};${l.color !== GREY ? 'font-weight:600;' : ''}">${escapeHtml(l.text)}</div>`
    + '</div>';
}

const NO_LINK = ['tiktok', 'youtube', 'instagram'];
const verdictColor = (j) => (j && j.verdict === 'up' ? GREEN : j && j.verdict === 'down' ? RED : '#111827');

/** One row per network, one line per cell: this week beside that network's usual week. */
function networkTable(networks) {
  const th = (h, i) => `<th style="padding:6px 4px;border-bottom:2px solid #e5e7eb;text-align:${i ? 'right' : 'left'};font-size:14px;color:${GREY};font-weight:600;white-space:nowrap;">${h}</th>`;
  const head = ['Network', 'Posts', 'Views', 'Usual views', 'Visits'].map(th).join('');
  const td = (text, j, color) => `<td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;text-align:right;font-size:14px;white-space:nowrap;color:${color || verdictColor(j)};${j && ['up', 'down'].includes(j.verdict) ? 'font-weight:600;' : ''}">${escapeHtml(text)}</td>`;
  const rows = networks.map((r) => {
    const usual = r.reachJudge && r.reachJudge.mean != null ? fmt(r.reachJudge.mean) : '–';
    return `<tr><td style="padding:6px 4px;border-bottom:1px solid #e5e7eb;font-size:14px;font-weight:600;white-space:nowrap;"><span style="display:inline-block;width:8px;height:8px;border-radius:4px;background:${NET_COLORS[r.network] || GREY};margin-right:6px;"></span>${escapeHtml(r.name)}</td>`
      + td(String(r.posts))
      + td(r.reach == null ? '–' : fmt(r.reach), r.reachJudge)
      + td(r.reach == null ? '–' : usual, null, GREY)
      // Video networks' posts carry no link, so a zero there is not a result.
      + td(!r.people && NO_LINK.includes(r.network) ? '–' : fmt(r.people), r.peopleJudge)
      + '</tr>';
  }).join('');
  return `<table role="presentation" style="width:100%;border-collapse:collapse;margin:4px 0 4px;"><tr>${head}</tr>${rows}</table>`
    ;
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
      title: { display: true, text: 'Visits from automatic posts, per week', fontSize: 16 },
      layout: { padding: 4 },
      legend: { position: 'bottom', labels: { boxWidth: 12, fontSize: 14 } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 13 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { beginAtZero: true, precision: 0, fontSize: 13 } }],
      },
    },
  };
}

/** The whole email body. images: {people: src} (cid: or data: URL) when rendered. */
function buildHtml(report, { images = {} } = {}) {
  const t = report.tiles;
  const parts = [];
  parts.push(`<h1 style="font-size:22px;margin:0 0 4px;">Your social channels, week of ${escapeHtml(shortDate(report.week))}</h1>`);
    parts.push(`<p style="margin:0 0 12px;font-size:16px;"><strong>${escapeHtml(report.verdict)}</strong> ${report.posted} posts went out (usual ${report.postedNormal == null ? 'n/a' : Math.round(report.postedNormal)}).</p>`);
  parts.push('<div style="font-size:0;margin:4px 0 4px;">'
    + tile('Views', fmt(t.reach.value), t.reach)
    + tile('Likes and shares', fmt(t.likes.value), t.likes)
    + tile('Site visits from posts', fmt(t.people.value), t.people)
    + '</div>');
  const rj = judgeLine(t.reddit);
  parts.push(`<p style="margin:0 0 8px;font-size:15px;">Reddit, mostly your own posts, sent <strong>${fmt(t.reddit.value)}</strong> visits: <span style="color:${rj.color};">${escapeHtml(rj.text.charAt(0).toLowerCase() + rj.text.slice(1))}</span>.</p>`);

  if (report.standouts.length) {
    parts.push(`${H2}Posts that broke out</h2>`);
    parts.push(report.standouts.map((s) => `<p style="margin:6px 0;font-size:15px;"><strong>${escapeHtml(NETWORK_NAMES[s.service])}:</strong> ${s.link ? `<a href="${attr(s.link)}" style="color:#2563eb;">${escapeHtml(s.title)}</a>` : escapeHtml(s.title)}<br><span style="color:${GREEN};font-weight:600;">${fmt(s.reach)} views, ${s.times.toFixed(1)}x a typical ${escapeHtml(NETWORK_NAMES[s.service])} post</span> <span style="color:${GREY};">(typical post ${fmt(s.typical)})</span></p>`).join(''));
    if (report.standoutPattern) parts.push(`<p style="margin:8px 0;font-size:15px;padding:8px 10px;background:#f0fdf4;border-radius:6px;">${escapeHtml(report.standoutPattern)}</p>`);
  }

  if (images.people) parts.push(`<p style="margin:12px 0 8px;"><img src="${attr(images.people)}" alt="Visits from automatic posts, per week" width="600" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`);

  parts.push(`${H2}By network</h2>`);
  parts.push(networkTable(report.networks));

  // Slow-moving 8-week calls go in the first email of each month only, so they don't repeat weekly.
  const decisions = report.monthly ? report.decisions.filter((d) => d.kind !== 'standout') : [];
  if (decisions.length) {
    parts.push(`${H2}Worth deciding</h2>`);
    parts.push(`<ul style="margin:0;padding-left:20px;font-size:15px;">${decisions.map((d) => `<li style="margin:6px 0;">${escapeHtml(d.text)}</li>`).join('')}</ul>`);
  }

  const held = report.realWeeks < report.minRealWeeks ? ` Drops are flagged once ${report.minRealWeeks} weeks are measured the same way (${report.realWeeks} so far).` : '';
  parts.push(`<p style="margin:16px 0 0;font-size:14px;color:${GREY};">Usual views is each network's average week over the last 8. A visit counts a person once a day. Views count impressions on X and Facebook; Buffer gives no follower counts.${held}</p>`);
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
