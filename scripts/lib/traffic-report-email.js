/**
 * traffic-report-email.js — email the weekly traffic-source report to the owner.
 *
 * The report is produced by scripts/analyze-traffic-sources.js as markdown and
 * rendered on the GitHub Actions run Summary page. The owner never opens
 * GitHub (2026-09-20: "I never go there. I never had"), so the run also sends
 * the report as an email. Transactional send to OWNER_EMAIL only — never a
 * broadcast (CLAUDE.md rule 17).
 *
 * The email body is the top of the report (the "What changed" list, the
 * channel table and "How to read this"); the full report with every weekly
 * table is attached as markdown so the inbox message stays short.
 *
 * Markdown → HTML is a small purpose-built renderer (headings, paragraphs,
 * bullets, bold, tables, blockquotes) — the report only uses those, and the
 * repo has no markdown dependency.
 *
 * Above the summary sits a Google Analytics-style block (BRO-4136): nine
 * metric tiles and two charts, built from traffic-metrics.json (written by
 * analyze-traffic-sources.js via scripts/lib/traffic-metrics.js). They are
 * passed as data, not as markdown. Charts are rendered to PNG by QuickChart
 * at SEND time and attached inline (cid:), so the inbox never depends on a
 * third-party image host being up when the email is opened; if QuickChart is
 * down at send time the email goes out without the charts.
 *
 * Requires env: RESEND_API_KEY, OWNER_EMAIL
 */
const fs = require('fs');
const { postJSON, escapeHtml, FONT } = require('./email-templates');
const { networkName } = require('./social-report');

const FROM_EMAIL = 'updates@broadwayscorecard.com';
const FROM_NAME = 'BWSC Traffic';

function inline(md) {
  return escapeHtml(md)
    .replace(/\\\|/g, '|') // mdCell() escapes pipes in the report; not needed in HTML
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,;:!?]|$)/g, '$1<em>$2</em>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

/** Render the subset of markdown the traffic report uses. Exported for tests. */
function markdownToHtml(md) {
  const lines = String(md).split('\n');
  const out = [];
  let i = 0;
  const cell = 'padding:4px 8px;border-bottom:1px solid #e5e7eb;text-align:left;font-size:13px;';
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      const lvl = Math.min(h[1].length + 1, 6); // report's h1 → h2 (email already has a title)
      const size = lvl === 2 ? 20 : lvl === 3 ? 16 : 14;
      out.push(`<h${lvl} style="font-size:${size}px;margin:20px 0 8px;">${inline(h[2])}</h${lvl}>`);
      i++; continue;
    }
    if (line.startsWith('|')) {
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) { rows.push(lines[i]); i++; }
      const parse = (r) => r.replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const header = parse(rows[0]);
      const body = rows.slice(2).map(parse);
      out.push('<table style="border-collapse:collapse;margin:8px 0;">'
        + `<tr>${header.map((c) => `<th style="${cell}font-weight:600;background:#f3f4f6;">${inline(c)}</th>`).join('')}</tr>`
        + body.map((r) => `<tr>${r.map((c) => `<td style="${cell}">${inline(c)}</td>`).join('')}</tr>`).join('')
        + '</table>');
      continue;
    }
    if (line.startsWith('>')) {
      const q = [];
      while (i < lines.length && lines[i].startsWith('>')) { q.push(lines[i].replace(/^>\s?/, '')); i++; }
      out.push(`<blockquote style="border-left:4px solid #f59e0b;background:#fffbeb;padding:8px 12px;margin:8px 0;">${markdownToHtml(q.join('\n'))}</blockquote>`);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*]\s+/, '')); i++; }
      out.push(`<ul style="margin:8px 0;padding-left:20px;">${items.map((t) => `<li style="margin:4px 0;">${inline(t)}</li>`).join('')}</ul>`);
      continue;
    }
    const para = [];
    while (i < lines.length && lines[i].trim() && !/^(#|\||>|\s*[-*]\s)/.test(lines[i])) { para.push(lines[i]); i++; }
    // Every iteration MUST consume at least one line — a line no branch claims
    // (e.g. "#", "|" alone) would otherwise loop forever (Codex review).
    if (!para.length) { para.push(lines[i]); i++; }
    out.push(`<p style="margin:8px 0;">${inline(para.join(' '))}</p>`);
  }
  return out.join('\n');
}

/**
 * Split the report: everything before the first tool section ("## PostHog" /
 * "## GA4") is the summary that goes in the email body. Exported for tests.
 */
function splitReport(md) {
  const idx = md.search(/^## (PostHog|GA4)/m);
  return idx === -1 ? { summary: md, rest: '' } : { summary: md.slice(0, idx), rest: md.slice(idx) };
}

function buildSubject(md) {
  const title = (md.match(/^# (.+)$/m) || [, 'Traffic sources'])[1];
  const incomplete = /Incomplete report/.test(md) ? ' (incomplete)' : '';
  // Count only the headline list under "What changed" (the "How to read" bullets are bold too).
  const changed = (md.split(/^## What changed/m)[1] || '').split(/^## /m)[0];
  const spikes = (changed.match(/^- \*\*/gm) || []).length;
  const range = title.replace(/^Traffic sources — /, '');
  // "biggest changes", not "spikes": the headline list is capped and deduped,
  // so it is a highlight count, not the number of spikes detected.
  return `Weekly traffic report${incomplete}: ${spikes} biggest change${spikes === 1 ? '' : 's'}, ${range}`;
}

/** Subject from the human summary: the week and the one-line gist. */
function buildHumanSubject(md) {
  const week = (md.match(/^# Your traffic, week of (.+)$/m) || [, ''])[1];
  const count = (md.match(/\*\*In short\.\*\* Last week the site had ([\d,]+) visits/) || [])[1];
  const mv = md.match(/visits \([^)]*\), (about the same as|(\d+)% (more|fewer) than) a typical week/) || [];
  const move = mv[1] ? (mv[2] ? `, ${mv[2]}% ${mv[3]} than usual` : ', about usual') : '';
  const incomplete = /Part of the data did not load/.test(md) ? ' (partial data)' : '';
  return `Your traffic, week of ${week}${count ? `: ${count} visits${move}` : ''}${incomplete}`;
}

const attr = (v) => escapeHtml(v).replace(/"/g, '&quot;'); // escapeHtml skips quotes

/**
 * The tiles as wrapping inline-blocks ("fluid hybrid"): 3 across in a desktop
 * inbox, 2 across on a phone, no media queries (Gmail apps ignore many). A
 * fixed 3-column table overflowed a 390px iPhone screen. Inline styles only.
 * Exported for tests.
 */
function tilesHtml(tiles) {
  if (!Array.isArray(tiles) || !tiles.length) return '';
  const tile = (t) => {
    const lines = (t.lines || []).map((l) => {
      // BRO-9736: a {text, tone} line colours its leading figure only when tone is 'up'/'down'
      // (outside the normal range, insight-gate.js); a plain change stays grey.
      if (l && typeof l === 'object') {
        const m2 = String(l.text).match(/^([+−±-]\d+%)(.*)$/);
        const c = l.tone === 'up' ? '#047857' : l.tone === 'down' ? '#b91c1c' : null;
        if (!m2 || !c) return `<div style="font-size:12px;color:#6b7280;">${escapeHtml(l.text)}</div>`;
        return `<div style="font-size:12px;color:#6b7280;"><span style="color:${c};font-weight:600;">${escapeHtml(m2[1])}</span>${escapeHtml(m2[2])}</div>`;
      }
      // Colour only the leading change figure: green up, red down.
      const m = String(l).match(/^([+−-]\d+%)(.*)$/);
      if (!m) return `<div style="font-size:12px;color:#6b7280;">${escapeHtml(l)}</div>`;
      const color = m[1].startsWith('+') ? '#047857' : '#b91c1c';
      return `<div style="font-size:12px;color:#6b7280;"><span style="color:${color};font-weight:600;">${escapeHtml(m[1])}</span>${escapeHtml(m[2])}</div>`;
    }).join('');
    const size = String(t.value).length > 12 ? 16 : 24;
    return `<div class="bwsc-tile" style="display:inline-block;box-sizing:border-box;width:31.3%;min-width:150px;min-height:96px;margin:0 1% 8px 0;padding:10px 12px;border:1px solid #e5e7eb;border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.35;">`
      + `<div style="font-size:11px;letter-spacing:0.04em;text-transform:uppercase;color:#6b7280;">${escapeHtml(t.label)}</div>`
      + `<div style="font-size:${size}px;font-weight:700;color:#111827;margin:4px 0 2px;line-height:1.2;">${escapeHtml(t.value)}</div>${lines}</div>`;
  };
  // font-size:0 removes the whitespace gaps between inline-blocks.
  return `<div style="font-size:0;margin:8px 0 12px;">${tiles.map(tile).join('')}</div>`;
}

/** Inline chart images; `images` is [{ cid, alt }] for charts that rendered. */
function chartsHtml(images) {
  return (images || []).map((im) => `<p style="margin:12px 0;"><img src="cid:${attr(im.cid)}" alt="${attr(im.alt)}" width="640" style="max-width:100%;height:auto;border:1px solid #e5e7eb;border-radius:6px;"></p>`).join('');
}

/**
 * @param md the summary (or report) markdown
 * @param opts.tiles / opts.images  the GA-style block, placed right under the title
 * @param opts.dashboardUrl         footer link to /admin/traffic
 * @param opts.accounts             { lines, url }: the Accounts section (BRO-4615)
 * @param opts.social               scripts/lib/social-report.js output: the Social section (BRO-6377)
 * @param opts.competitors          competitor-watch-section.js loadCompetitorSection output (BRO-9031)
 */
function buildHtml(md, { runUrl, tiles, images, dashboardUrl, accounts, social, competitors } = {}) {
  const { summary } = splitReport(md);
  // Title first, then the tiles and charts, then the rest of the summary.
  const firstBreak = summary.indexOf('\n');
  const hasTitle = /^# /.test(summary) && firstBreak !== -1;
  const title = hasTitle ? summary.slice(0, firstBreak) : '';
  const rest = hasTitle ? summary.slice(firstBreak + 1) : summary;
  const block = tilesHtml(tiles) + chartsHtml(images);
  const dash = dashboardUrl ? `<p style="margin:16px 0;font-size:14px;"><a href="${attr(dashboardUrl)}" style="color:#2563eb;font-weight:600;">See the dashboard</a> for the full charts, 52 weeks back.</p>` : '';
  const acct = accountsHtml(accounts) + socialHtml(social) + require('./competitor-watch-section').competitorHtml(competitors);
  const safeUrl = runUrl ? attr(runUrl) : '';
  const link = runUrl ? `<p style="margin:16px 0;color:#9ca3af;font-size:11px;">Run log (for debugging only): <a href="${safeUrl}">${safeUrl}</a></p>` : '';
  return `<div style="font-family:${FONT};font-size:14px;line-height:1.5;color:#111827;max-width:720px;">${title ? markdownToHtml(title) : ''}${block}${markdownToHtml(rest)}${acct}${dash}${link}</div>`;
}

/**
 * The short Monday email (BRO-9736, the layout the owner approved Dec 22 2026): a short-version
 * box, tiles that colour only unusual weeks, Google in context, the visits chart, the iPhone app,
 * signed-in readers, then the existing Social and competitor sections, and a method footnote.
 * `b` is scripts/lib/weekly-brief.js buildBrief output; `shareImage`/`images` are rendered charts.
 */
function briefHtml(b, { title, shareImage, images, social, competitors, dashboardUrl, accountsUrl, runUrl }) {
  const p = (t, extra = '') => `<p style="margin:6px 0;${extra}">${t}</p>`;
  const small = 'font-size:12px;color:#6b7280;';
  const box = `<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:10px 14px;margin:8px 0 12px;"><div style="font-weight:700;margin-bottom:4px;">The short version</div><ul style="margin:0;padding-left:18px;">${b.bullets.map((x) => `<li style="margin:3px 0;">${x}</li>`).join('')}</ul></div>`;
  let html = `<h2 style="font-size:20px;margin:4px 0 8px;">${escapeHtml(title)}</h2>${box}${tilesHtml(b.tiles)}`;
  // Google in context: the share chart and only the pages that call for a decision.
  if (b.share || b.clickRows.length) {
    html += `${H2}Google search, in context</h2>`;
    if (b.share) html += p(`Clicks per Broadway search: ${b.share.current}, usual range ${b.share.band[0]} to ${b.share.band[1]}.`);
    if (shareImage) html += chartsHtml([shareImage]);
    if (b.clickRows.length) {
      const td = 'padding:6px 4px;border-bottom:1px solid #e5e7eb;font-size:13px;';
      html += `${H3}Pages Google shows but people skip</h3><table style="border-collapse:collapse;width:100%;"><tr><th style="${td}text-align:left;color:#6b7280;">Page</th><th style="${td}text-align:right;color:#6b7280;">Position</th><th style="${td}text-align:right;color:#6b7280;">Clicks</th><th style="${td}text-align:right;color:#6b7280;">Usual there</th></tr>`
        + b.clickRows.map((r) => `<tr><td style="${td}">${escapeHtml(r.page)}</td><td style="${td}text-align:right;">${r.position}</td><td style="${td}text-align:right;color:#b91c1c;font-weight:600;">${r.clicks}</td><td style="${td}text-align:right;">${r.expected}</td></tr>`).join('') + '</table>';
    }
  }
  if (b.actions.length) html += `${H2}Worth acting on</h2><ul style="margin:0;padding-left:20px;">${b.actions.map((x) => `<li style="margin:4px 0;">${x}</li>`).join('')}</ul>`;
  if (images && images.length) html += `${H2}Visits per week</h2>${chartsHtml(images.slice(0, 1))}`;
  if (b.appTiles.length || b.appLine) html += `${H2}iPhone app</h2>${tilesHtml(b.appTiles)}${b.appLine ? p(escapeHtml(b.appLine)) : ''}`;
  if (b.readers.length) html += `${H2}Signed-in readers</h2>${tilesHtml(b.readers)}${accountsUrl ? p(`<a href="${attr(accountsUrl)}" style="${LINK}">Accounts page</a> for the daily numbers.`, small) : ''}`;
  // Social: the one-line takeaway; every post and comment moves to the separate social email.
  if (social && social.weekly && social.weekly.takeaway) html += `${H2}Social</h2>${p(escapeHtml(social.weekly.takeaway))}${p('Every post, comment and channel is in the weekly social email.', small)}`;
  else if (social && social.error) html += socialHtml(social);
  html += require('./competitor-watch-section').competitorHtml(competitors);
  html += `<div style="margin-top:20px;border-top:1px solid #e5e7eb;padding-top:8px;">${b.footnote.map((f) => p(escapeHtml(f), small)).join('')}${p('The full report, every page and every show, is attached.', small)}</div>`;
  if (dashboardUrl) html += p(`<a href="${attr(dashboardUrl)}" style="${LINK}font-weight:600;">See the dashboard</a> for the full charts.`);
  if (runUrl) html += p(`Run log (for debugging only): <a href="${attr(runUrl)}">${escapeHtml(runUrl)}</a>`, 'color:#9ca3af;font-size:11px;');
  return `<div style="font-family:${FONT};font-size:14px;line-height:1.5;color:#111827;max-width:720px;">${html}</div>`;
}

/** account-dashboard.json as-is (null when absent, unreadable or older than 3 days). */
function loadAccountsRaw(accountsPath, now = Date.now()) {
  if (!accountsPath || !fs.existsSync(accountsPath)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    return d.generatedAt && now - Date.parse(d.generatedAt) <= 3 * 86400000 ? d : null;
  } catch { return null; }
}

/**
 * Accounts section of the Monday email (BRO-4615): the plain-English lines
 * from scripts/lib/account-metrics.js weeklySummaryLines, read from the
 * account-dashboard.json the accounts job keeps in the private repo.
 */
function accountsHtml(accounts) {
  if (!accounts || !Array.isArray(accounts.lines) || !accounts.lines.length) return '';
  const items = accounts.lines.map((l) => `<li style="margin:4px 0;">${inline(l)}</li>`).join('');
  const more = accounts.url ? `<p style="margin:8px 0 16px;font-size:14px;"><a href="${attr(accounts.url)}" style="color:#2563eb;font-weight:600;">Open the accounts page</a> for the daily numbers and the sign-up funnel.</p>` : '';
  return `<h2 style="font-size:18px;margin:24px 0 8px;">Accounts</h2><ul style="margin:0;padding-left:20px;">${items}</ul>${more}`;
}

/** account-dashboard.json → { lines, url }, or null when absent/unreadable/stale. */
function loadAccountsSection(accountsPath, url, now = Date.now()) {
  if (!accountsPath || !fs.existsSync(accountsPath)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(accountsPath, 'utf8'));
    // Older than 3 days = the accounts job is broken; don't mail stale numbers as this week's.
    if (!d.generatedAt || now - Date.parse(d.generatedAt) > 3 * 86400000) return null;
    const lines = require('./account-metrics').weeklySummaryLines(d);
    return lines.length ? { lines, url } : null;
  } catch (e) {
    console.error(`[email] accounts summary at ${accountsPath} unreadable (${e.message}); sending without it`);
    return null;
  }
}

const H2 = '<h2 style="font-size:18px;margin:24px 0 8px;">';
const H3 = '<h3 style="font-size:15px;margin:16px 0 6px;">';
const LINK = 'color:#2563eb;';

/**
 * Social section of the Monday email (BRO-6377), from the social-report.json
 * scripts/build-social-report.js writes. An {error} report renders one line,
 * so a broken Buffer key is visible instead of the section just vanishing.
 */
function socialHtml(social) {
  if (!social) return '';
  if (social.error) return `${H2}Social</h2><p style="margin:0 0 16px;color:#6b7280;">Social numbers are unavailable this week (${escapeHtml(social.error)}).</p>`;
  const w = social.weekly;
  if (!w) return '';
  const a = (href, text) => (href ? `<a href="${attr(href)}" style="${LINK}">${escapeHtml(text)}</a>` : escapeHtml(text));
  let html = `${H2}Social</h2><p style="margin:0 0 8px;">${escapeHtml(w.takeaway)}</p>`;
  const picks = [];
  if (w.best) picks.push(`<li style="margin:4px 0;"><strong>Best:</strong> ${a(w.best.link, w.best.line)}</li>`);
  if (w.worst) picks.push(`<li style="margin:4px 0;"><strong>Worst:</strong> ${a(w.worst.link, w.worst.line)}</li>`);
  if (picks.length) html += `<ul style="margin:0 0 8px;padding-left:20px;">${picks.join('')}</ul>`;
  if (w.shows && w.shows.length) {
    html += `<ul style="margin:0 0 8px;padding-left:20px;">${w.shows.map((g) => `<li style="margin:6px 0;">${a(g.link, g.title)}: ${escapeHtml(g.line)}</li>`).join('')}</ul>`;
    html += '<p style="margin:0 0 8px;color:#6b7280;font-size:12px;">Likes and shares include reposts and saves. Site visits are people who came to the site from a post. Bluesky reports no views.</p>';
  }
  if (w.comments && w.comments.length) {
    html += `${H3}Comments to answer</h3><ul style="margin:0;padding-left:20px;">${w.comments.map((c) => `<li style="margin:6px 0;">${a(c.link, `${c.title} on ${c.network}`)}: ${c.comments === 1 ? '1 comment' : `${c.comments} comments`}. A reply you could adapt: <em>${escapeHtml(c.suggestedReply)}</em></li>`).join('')}</ul>`;
  }
  if (w.bio && w.bio.views) {
    const by = (w.bio.bySource || []).filter((s) => s.source !== 'none').map((s) => `${networkName(s.source)} ${s.views}`).join(', ');
    html += `<p style="margin:8px 0;">The link-in-bio page had ${w.bio.views === 1 ? '1 visit' : `${w.bio.views} visits`}${by ? ` (${escapeHtml(by)})` : ''}.</p>`;
  }
  const list = (items, cap, more) => {
    const shown = items.slice(0, cap).map((x) => `<li style="margin:4px 0;">${a(x.link, x.title)}: ${escapeHtml(x.line || x.reason)}</li>`);
    if (items.length > cap) shown.push(`<li style="margin:4px 0;color:#6b7280;">and ${items.length - cap} more ${more}</li>`);
    return `<ul style="margin:0 0 8px;padding-left:20px;">${shown.join('')}</ul>`;
  };
  if (w.upcoming && w.upcoming.length) html += `${H3}Coming up this week</h3>${list(w.upcoming, 8, 'later in the week')}`;
  const skipped = (w.skipped || []).filter((x) => x.final);
  const waiting = (w.skipped || []).filter((x) => !x.final);
  if (skipped.length || waiting.length) {
    html += `${H3}Skipped and why</h3>`;
    if (skipped.length) html += list(skipped, 6, 'skipped');
    if (waiting.length) html += `<p style="margin:0 0 4px;">Opened recently but not posted yet (each can still post once its score is ready):</p>${list(waiting, 5, 'still waiting')}`;
  }
  if (w.timing && w.timing.length) html += `<p style="margin:8px 0;"><strong>Posting times:</strong> ${w.timing.map(escapeHtml).join(' ')}</p>`;
  if (social.monthly && social.monthly.lines && social.monthly.lines.length) {
    html += `${H3}This month: what to keep or drop</h3><ul style="margin:0;padding-left:20px;">${social.monthly.lines.map((l) => `<li style="margin:4px 0;">${escapeHtml(l)}</li>`).join('')}</ul>`;
  }
  return html;
}

/** social-report.json → the report, or null when absent/unreadable/stale (older than 3 days, like Accounts). */
function loadSocialSection(socialPath, now = Date.now()) {
  if (!socialPath || !fs.existsSync(socialPath)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(socialPath, 'utf8'));
    if (!d.generatedAt || now - Date.parse(d.generatedAt) > 3 * 86400000) return null;
    return d;
  } catch (e) {
    console.error(`[email] social report at ${socialPath} unreadable (${e.message}); sending without it`);
    return null;
  }
}

const QUICKCHART_URL = 'https://quickchart.io/chart';

/**
 * Render a Chart.js config to PNG via QuickChart's POST endpoint (no URL
 * length limit, no API key). Returns a Buffer, or null on any failure — the
 * caller then sends without that chart. `fetchImpl` is injectable for tests.
 */
async function renderChartPng(config, { width = 640, height = 260, timeoutMs = 15000, fetchImpl = fetch } = {}) {
  try {
    const res = await fetchImpl(QUICKCHART_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chart: config, width, height, backgroundColor: 'white', devicePixelRatio: 2, format: 'png' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) { console.error(`[email] QuickChart ${res.status}; sending without this chart`); return null; }
    const buf = Buffer.from(await res.arrayBuffer());
    // PNG signature check: an error page with a 200 must not go out as a broken image.
    if (buf.length < 100 || buf.readUInt32BE(0) !== 0x89504e47) { console.error('[email] QuickChart returned a non-PNG body; sending without this chart'); return null; }
    return buf;
  } catch (e) {
    console.error(`[email] QuickChart unreachable (${e.message}); sending without this chart`);
    return null;
  }
}

/** Render the charts in traffic-metrics.json → { images: [{cid, alt}], attachments: [...] }. */
async function renderCharts(charts, opts = {}) {
  const specs = [
    ['weekly', 'traffic-weekly', 'Visits per week, last 13 weeks', 260],
    ['topPages', 'traffic-top-pages', 'Top landing pages last week', 300],
  ];
  const images = [];
  const attachments = [];
  for (const [key, cid, alt, height] of specs) {
    if (!charts || !charts[key]) continue;
    const png = await renderChartPng(charts[key], { height, ...opts });
    if (!png) continue;
    images.push({ cid, alt });
    attachments.push({ filename: `${cid}.png`, content: png.toString('base64'), content_id: cid });
  }
  return { images, attachments };
}

/**
 * @param summaryPath the human summary (scripts/lib/traffic-report-human.js);
 *   when given it is the email body and the full report is only attached.
 *   Without it the top of the full report is used (older artifacts).
 */
/**
 * @param extrasPath       weekly-extras.json (BRO-9305): Google search, ticket commission, calendar
 * @param competitorsPath  competitor-watch report.json (BRO-9031), moved here from the retired growth brief
 * @param subjectPrefix    e.g. "[Preview] " for a test send
 */
async function sendTrafficReportEmail({ reportPath, summaryPath, metricsPath, dashboardUrl, accountsPath, accountsUrl, socialPath, extrasPath, competitorsPath, subjectPrefix = '', runUrl, dryRun = false, to } = {}) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  const OWNER_EMAIL = to || process.env.OWNER_EMAIL;
  if (!RESEND_API_KEY || !OWNER_EMAIL) return { sent: false, reason: 'RESEND_API_KEY or OWNER_EMAIL not set' };
  if (!fs.existsSync(reportPath)) return { sent: false, reason: `report not found: ${reportPath}` };

  const md = fs.readFileSync(reportPath, 'utf8');
  // An empty or truncated file must not go out looking like a clean report.
  if (!/^# /m.test(md) || !/^## What changed/m.test(md)) {
    return { sent: false, reason: `report at ${reportPath} is missing its title or "What changed" section (${md.length} bytes)` };
  }
  let body = md;
  let subject = buildSubject(md);
  if (summaryPath) {
    if (!fs.existsSync(summaryPath)) return { sent: false, reason: `summary not found: ${summaryPath}` };
    body = fs.readFileSync(summaryPath, 'utf8');
    if (!/^# Your traffic/m.test(body) || !/## What's working/.test(body)) return { sent: false, reason: `summary at ${summaryPath} is not a complete human summary (${body.length} bytes)` };
    subject = buildHumanSubject(body);
  }
  // The GA-style block is optional: an older artifact (or a failed metrics
  // write) still sends the plain summary.
  let tiles = null;
  let metricsJson = null;
  let charts = { images: [], attachments: [] };
  if (metricsPath && fs.existsSync(metricsPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
      metricsJson = m;
      tiles = m.tiles;
      charts = await renderCharts(m.charts);
    } catch (e) { console.error(`[email] metrics at ${metricsPath} unreadable (${e.message}); sending without tiles`); }
  }
  const accounts = loadAccountsSection(accountsPath, accountsUrl);
  const social = loadSocialSection(socialPath);
  const X = require('./weekly-extras');
  const extras = X.loadExtras(extrasPath);
  if (extras) { body = X.insertExtras(body, extras); tiles = X.mergeTiles(tiles, extras); }
  const competitors = require('./competitor-watch-section').loadCompetitorSection(competitorsPath);
  subject = `${subjectPrefix}${subject}`;
  let html = null;
  const extraAttachments = [];
  const ds = ((((metricsJson || {}).charts || {}).weekly || {}).data || {});
  // The visits series must end on the same Monday as every other number in the brief.
  const visitsAligned = extras && extras.week && ds.labels && ds.labels.length
    && ds.labels[ds.labels.length - 1] === new Date(`${extras.week.start}T00:00:00Z`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const wantsSite = Boolean(extrasPath); // the Monday run always asks for the website numbers
  let olderWhy = !wantsSite ? null : !extras ? 'the numbers file is missing or out of date' : !extras.brief ? 'the numbers step crashed' : extras.brief.error || (extras.brief.site ? extras.brief.site.error : 'no website numbers'); // why the older layout is going out
  if (extras && extras.brief && extras.brief.site && !extras.brief.site.error) try {
    // BRO-9736: website first, then people. Any fault falls back to the short layout below.
    const M = require('./monday-report');
    const H = require('./traffic-report-human');
    const shows = H.loadShows();
    const raw = loadAccountsRaw(accountsPath);
    const m = M.buildMondayReport({ week: extras.week, ...extras.brief, accountTotal: raw && raw.accounts ? raw.accounts.total : null, // Only once Sunday has ended in New York: an older file holds half a day of it.
      signups: raw && raw.generatedAt && require('./monday-report-gather').nyDay(raw.generatedAt) > extras.week.end ? raw.nyDaily : null, pageName: (path) => H.pageName(path, shows).replace(/^the /, '').replace(/ page$/, '').replace(/^./, (c) => c.toUpperCase()) });
    const img = {}; const files = [];
    for (const [k, c] of Object.entries(m.charts)) {
      const png = await renderChartPng(c.config, { width: 420, height: c.height });
      if (png) { img[k] = `monday-${k}`; files.push({ filename: `monday-${k}.png`, content: png.toString('base64'), content_id: `monday-${k}` }); }
    }
    const links = (dashboardUrl ? `<p style="margin:12px 0 0;font-size:14px;"><a href="${attr(dashboardUrl)}" style="${LINK}">Full dashboard</a>${accountsUrl ? ` · <a href="${attr(accountsUrl)}" style="${LINK}">Accounts page</a>` : ''}</p>` : '')
      + (runUrl ? `<p style="margin:6px 0;color:#9ca3af;font-size:11px;">Run log (for debugging only): <a href="${attr(runUrl)}">${escapeHtml(runUrl)}</a></p>` : '');
    html = M.wrap(M.assertClean(m.html(img)) + (social && social.error ? socialHtml(social) : '') + require('./competitor-watch-section').competitorHtml(competitors) + m.foot + links);
    subject = `${subjectPrefix}${m.subject}`;
    charts = { images: Object.values(img), attachments: [] };
    extraAttachments.push(...files, { filename: 'traffic-summary.md', content: Buffer.from(body).toString('base64') });
  } catch (e) {
    console.error(`[email] website-and-people layout failed (${e.message}); trying the short layout`);
    olderWhy = `the new layout failed: ${e.message}`;
    html = null; extraAttachments.length = 0;
  }
  if (!html && extras && extras.brief && !extras.brief.error && metricsJson) try {
    // BRO-9736: the short layout. The long human summary goes into the attachment.
    const H = require('./traffic-report-human');
    const shows = H.loadShows();
    const sets = ds.datasets || [];
    if (!visitsAligned) console.error('[email] visits chart does not end on the brief week; leaving the visits tile out');
    const b = require('./weekly-brief').buildBrief({
      week: extras.week, visits: visitsAligned && sets[0] ? sets[0].data.slice(-9) : null,
      tickets: extras.brief.tickets, search: extras.brief.search, app: extras.brief.app,
      accounts: loadAccountsRaw(accountsPath), pageName: (path) => H.pageName(path, shows).replace(/^the /, '').replace(/^./, (c) => c.toUpperCase()),
    });
    let shareImage = null;
    const cfg = require('./weekly-brief').shareChartConfig(b.share);
    if (cfg) {
      const png = await renderChartPng(cfg, { height: 280 });
      if (png) { shareImage = { cid: 'google-share', alt: 'Google clicks per Broadway search' }; extraAttachments.push({ filename: 'google-share.png', content: png.toString('base64'), content_id: 'google-share' }); }
    }
    const title = `Your week: ${b.weekLabel}`;
    subject = `${subjectPrefix}${b.subject}`;
    html = briefHtml(b, { title, shareImage, images: charts.images, social, competitors, dashboardUrl, accountsUrl, runUrl });
    extraAttachments.push({ filename: 'traffic-summary.md', content: Buffer.from(body).toString('base64') });
  } catch (e) {
    // Any fault in the short layout falls back to the old one: the email must still go out.
    console.error(`[email] short layout failed (${e.message}); sending the full layout`);
    html = null; extraAttachments.length = 0; subject = `${subjectPrefix}${summaryPath ? buildHumanSubject(body) : buildSubject(md)}`;
  }
  if (!html) {
    html = buildHtml(body, { runUrl, tiles, images: charts.images, dashboardUrl, accounts, social, competitors });
  }
  if (olderWhy) {
    console.error(`::warning::[email] older layout sent: ${olderWhy}`);
    html = `<p style="margin:0 0 12px;font-size:14px;color:#c2410c;">The full visitor report is missing this week, so this is the older, shorter version (${escapeHtml(olderWhy)}).</p>${html}`;
  }
  html = require('./email-type-floor.js').enforceTypeFloor(html);
  if (Buffer.byteLength(html) > 100000) console.error(`::warning::[email] ${Buffer.byteLength(html)} bytes: Gmail cuts emails off at 102,000, so the end will be hidden behind a link`);
  charts.attachments.push(...extraAttachments.filter((a) => a.content_id));
  if (dryRun) {
    console.log(`[email] DRY RUN — would send "${subject}" to ${OWNER_EMAIL} (${html.length} bytes HTML, ${tiles ? tiles.length : 0} tiles, ${charts.images.length} charts, ${md.length} bytes attachment)`);
    return { sent: false, reason: 'dry-run', subject, html, attachments: charts.attachments };
  }
  try {
    await postJSON('https://api.resend.com/emails', {
      from: `${FROM_NAME} <${FROM_EMAIL}>`,
      to: [OWNER_EMAIL],
      subject,
      html,
      attachments: [...charts.attachments, ...extraAttachments.filter((a) => !a.content_id), { filename: 'traffic-sources-report.md', content: Buffer.from(md).toString('base64') }],
    }, { Authorization: `Bearer ${RESEND_API_KEY}` });
    return { sent: true, subject, to: OWNER_EMAIL };
  } catch (e) {
    return { sent: false, reason: `Resend API error: ${e.message}` };
  }
}

module.exports = { briefHtml, loadAccountsRaw, sendTrafficReportEmail, accountsHtml, loadAccountsSection, socialHtml, loadSocialSection, markdownToHtml, splitReport, buildSubject, buildHumanSubject, buildHtml, tilesHtml, chartsHtml, renderChartPng, renderCharts };
