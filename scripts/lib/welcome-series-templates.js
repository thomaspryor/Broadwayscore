'use strict';

/**
 * welcome-series-templates.js (BRO-9316): the getting-started emails.
 *
 * Every builder returns { subject, preheader, html, text }. Copy follows the
 * owner-approved "take five" page and Tom's reader voice: first person, "I"
 * never "we", signed "Tom", no ™, no em dashes, casual and thankful.
 *
 * Inputs are plain data the sender prepares (scripts/send-welcome-series.js);
 * the Scorecard numbers come from the site's own Scorecard code
 * (src/lib/stats-ui/critics.ts) so the email and My Shows > Scorecard agree.
 *
 * Layout matches the other reader emails (welcome-email.js, follow updates):
 * dark page, 560px column, two-tone wordmark, #1a1a24 cards, table markup
 * only (no flexbox, which Gmail and Outlook drop).
 */

const { FONT, escapeHtml, getScoreColor } = require('./email-templates');

const SITE = 'https://broadwayscorecard.com';
const GOLD = '#d4a574';
const SCORECARD_URL = `${SITE}/my-shows?tab=stats`;
const BEST_NOW_URL = `${SITE}/browse/best-broadway-show-right-now`;
const CLOSING_SOON_URL = `${SITE}/guides/broadway-shows-closing-soon`;
const FIND_SHOW_URL = `${SITE}/?status=all#search`;
const TO_SEE_URL = `${SITE}/my-shows?tab=watchlist`;
const MIN_ENTRIES_FOR_STATS = 3; // src/lib/stats-ui/bundle.ts, pinned by the unit test

const esc = escapeHtml;
const showUrl = (slug, query = '') => `${SITE}/show/${encodeURIComponent(slug)}${query}`;
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const abs = (p) => (!p ? null : p.startsWith('http') ? p : `${SITE}${p}`);

function hello(firstName) {
  return firstName ? `Hi ${firstName},` : 'Hi there,';
}

const INTRO_RATER = "I'm Tom. I built Broadway Scorecard on my own because I wanted one place that rounds up what every critic thinks of every show. Thanks for signing up.";
const INTRO_SHORT = "I'm Tom, the one guy behind Broadway Scorecard. Thanks for signing up.";
const CLOSE = 'If anything breaks or looks wrong, just reply. It comes straight to me.';

// ── Pieces ────────────────────────────────────────────────────────────────

function p(text, { size = 15, color = 'rgba(255,255,255,0.85)', align = 'left', pad = '8px 0' } = {}) {
  return `<tr><td style="padding:${pad};" align="${align}"><p style="margin:0;font-size:${size}px;color:${color};line-height:1.6;font-family:${FONT};text-align:${align};">${text}</p></td></tr>`;
}

function button(label, href) {
  return `<tr><td style="padding:14px 0 6px;" align="center"><a href="${esc(href)}" style="display:inline-block;padding:12px 28px;background-color:${GOLD};color:#0f0f14;font-size:15px;font-weight:700;text-decoration:none;border-radius:8px;font-family:${FONT};">${esc(label)}</a></td></tr>`;
}

function orLink(label, href) {
  return p(`or <a href="${esc(href)}" style="color:${GOLD};">${esc(label)}</a>`, { size: 14, align: 'center', pad: '2px 0 10px', color: 'rgba(255,255,255,0.7)' });
}

function badgeCell(score, label = 'Critics') {
  if (typeof score !== 'number' || !Number.isFinite(score)) return '';
  const sc = getScoreColor(score, 'broadway');
  return `<td width="56" valign="middle" style="width:56px;padding-left:10px;"><table cellpadding="0" cellspacing="0"><tr><td width="56" height="48" bgcolor="${sc.bg}" style="width:56px;height:48px;background-color:${sc.bg};background:${sc.bgGradient || sc.bg};border-radius:10px;text-align:center;vertical-align:middle;"><span style="font-size:20px;font-weight:800;color:${sc.text};font-family:${FONT};line-height:22px;">${Math.round(score)}</span><br><span style="font-size:9px;font-weight:700;color:${sc.text};font-family:${FONT};letter-spacing:0.4px;text-transform:uppercase;">${esc(label)}</span></td></tr></table></td>`;
}

function starsText(n) {
  const full = Math.floor(n);
  const half = n - full >= 0.5;
  return '★'.repeat(full) + (half ? '½' : '');
}

/** One show: thumbnail, title + lines, critic badge on the right. */
function showRow(show, lines = []) {
  const thumb = abs(show.thumb);
  const lineHtml = lines.filter(Boolean).map(l => `<br><span style="font-size:13px;color:rgba(255,255,255,0.65);line-height:1.5;font-family:${FONT};">${l}</span>`).join('');
  return `<table width="100%" cellpadding="0" cellspacing="0"><tr>
      ${thumb ? `<td width="48" valign="middle" style="width:48px;padding-right:12px;"><a href="${esc(showUrl(show.slug))}"><img src="${esc(thumb)}" alt="" width="48" style="display:block;width:48px;height:auto;border-radius:6px;border:0;"></a></td>` : ''}
      <td valign="middle"><a href="${esc(showUrl(show.slug))}" style="font-size:16px;font-weight:700;color:#ffffff;text-decoration:none;font-family:${FONT};">${esc(show.title)}</a>${lineHtml}</td>
      ${badgeCell(show.criticScore)}
    </tr></table>`;
}

function card(innerRows) {
  return `<tr><td style="padding:10px 0;"><table width="100%" cellpadding="0" cellspacing="0" bgcolor="#1a1a24" style="background-color:#1a1a24;background:#1a1a24;border-radius:12px;border:1px solid rgba(212,165,116,0.12);">${innerRows.map((r, i) => `<tr><td style="padding:14px 16px;${i ? 'border-top:1px solid rgba(255,255,255,0.06);' : ''}">${r}</td></tr>`).join('')}</table></td></tr>`;
}

/** Five empty stars, each a link that opens the rating with that many stars set. */
function starRow(slug) {
  const cells = [1, 2, 3, 4, 5].map(n => `<td align="center" style="padding:0 3px;"><a href="${esc(showUrl(slug, `?rate=1&stars=${n}`))}" style="display:inline-block;width:40px;height:40px;line-height:40px;font-size:28px;color:${GOLD};text-decoration:none;font-family:Arial,sans-serif;" title="${n} star${n === 1 ? '' : 's'}">&#9734;</a></td>`).join('');
  return `<table cellpadding="0" cellspacing="0" align="center" style="margin:10px auto 0;"><tr>${cells}</tr></table>
    <table width="236" cellpadding="0" cellspacing="0" align="center" style="margin:0 auto;"><tr><td data-caption style="font-size:11px;color:rgba(255,255,255,0.5);font-family:${FONT};">Didn't love it</td><td data-caption align="right" style="font-size:11px;color:rgba(255,255,255,0.5);font-family:${FONT};">Loved it</td></tr></table>`;
}

function saveButton(slug) {
  return `<table cellpadding="0" cellspacing="0" align="center" style="margin:12px auto 0;"><tr><td bgcolor="${GOLD}" style="background-color:${GOLD};border-radius:8px;"><a href="${esc(showUrl(slug, '?save=1'))}" style="display:inline-block;padding:9px 18px;font-size:14px;font-weight:700;color:#0f0f14;text-decoration:none;font-family:${FONT};">+ Save to my To See list</a></td></tr></table>`;
}

/** Big-number strip: [[value, caption], ...] */
function numbers(items) {
  const w = Math.floor(100 / items.length);
  return `<tr><td style="padding:10px 0;"><table width="100%" cellpadding="0" cellspacing="0" bgcolor="#1a1a24" style="background-color:#1a1a24;border-radius:12px;border:1px solid rgba(212,165,116,0.12);"><tr>${items.map(([v, c]) => `<td width="${w}%" align="center" valign="top" style="padding:14px 6px;"><span style="font-size:24px;font-weight:800;color:${GOLD};font-family:${FONT};">${esc(v)}</span><br><span style="font-size:12px;color:rgba(255,255,255,0.65);line-height:1.4;font-family:${FONT};">${esc(c)}</span></td>`).join('')}</tr></table></td></tr>`;
}

function dealLine(show) {
  const parts = [];
  if (show.lottery) parts.push(`Lottery $${show.lottery}`);
  if (show.rush) parts.push(`Rush $${show.rush}`);
  return parts.length ? `<span style="color:${GOLD};font-weight:600;">${esc(parts.join(' · '))}</span>` : '';
}

function infoLine(show) {
  return [show.venue, show.audienceGrade ? `Audiences: ${show.audienceGrade}` : null].filter(Boolean).map(esc).join(' · ');
}

function footer({ email, stopUrl }) {
  const who = email ? ` with ${esc(email)}` : '';
  return `<tr><td style="padding-top:20px;border-top:1px solid rgba(255,255,255,0.06);"><p style="margin:0;font-size:13px;color:rgba(255,255,255,0.55);line-height:1.6;font-family:${FONT};">You're getting this because you made a Broadway Scorecard account${who}. It's one of a few emails to help you get started. <a href="${esc(stopUrl)}" style="color:rgba(255,255,255,0.75);">Stop these getting-started emails</a> (you'll still get the Sunday email and opening nights).</p></td></tr>`;
}

function signature() {
  return `<tr><td style="padding:14px 0 20px;"><p style="margin:0;font-size:15px;color:#ffffff;line-height:1.5;font-family:${FONT};">Tom</p><p style="margin:0;font-size:13px;color:rgba(255,255,255,0.6);line-height:1.5;font-family:${FONT};">Broadway Scorecard</p></td></tr>`;
}

function page({ subject, preheader, rows, email, stopUrl }) {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark"><title>${esc(subject)}</title></head>
<body bgcolor="#0f0f14" style="margin:0;padding:0;background-color:#0f0f14;background:#0f0f14;font-family:${FONT};">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;color:#0f0f14;opacity:0;">${esc(preheader)}</div>
<table width="100%" cellpadding="0" cellspacing="0" bgcolor="#0f0f14" style="background-color:#0f0f14;background:#0f0f14;padding:28px 16px;">
<tr><td align="center" bgcolor="#0f0f14">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;">
  <tr><td style="padding-bottom:18px;border-bottom:1px solid rgba(212,165,116,0.2);"><span style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:-0.02em;font-family:${FONT};">Broadway</span><span style="font-size:22px;font-weight:800;color:${GOLD};letter-spacing:-0.02em;font-family:${FONT};">Scorecard</span></td></tr>
  <tr><td style="padding-top:18px;"></td></tr>
  ${rows.join('\n  ')}
  ${signature()}
  ${footer({ email, stopUrl })}
</table>
</td></tr></table>
</body></html>`;
}

/** Plain-text twin: strip tags from the same rows. */
function toText(rows, { email, stopUrl }) {
  const body = rows.join('\n')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gi, (m, href, label) => {
      const l = label.replace(/<[^>]+>/g, '').replace(/&#9734;/g, '').trim();
      return l ? `${l} (${href.replace(/&amp;/g, '&')})` : '';
    })
    .replace(/<td data-caption[^>]*>.*?<\/td>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<\/(tr|p|table)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .split('\n').map(s => s.trim()).filter((s, i, a) => s || (a[i - 1] && a[i - 1].trim()))
    .join('\n');
  return `${body}\n\nTom\nBroadway Scorecard\n\n--\nYou're getting this because you made a Broadway Scorecard account${email ? ` with ${email}` : ''}. Stop these getting-started emails: ${stopUrl}\n`;
}

function finish({ subject, preheader, rows, email, stopUrl }) {
  return { subject, preheader, html: page({ subject, preheader, rows, email, stopUrl }), text: toText(rows, { email, stopUrl }) };
}

/** The critic score is in the badge beside it, so the line carries only theirs. */
function youVsCriticsLine(r) {
  return `You gave it ${starsText(r.stars)}`;
}

function scorecardProgress(seenCount) {
  const left = Math.max(0, MIN_ENTRIES_FOR_STATS - seenCount);
  if (left === 0) return null;
  return left === 1
    ? 'Log one more show you\'ve seen and your Scorecard opens: how your taste compares with the critics, the shows you split with them on, and more.'
    : `Log ${left} more shows you've seen and your Scorecard opens: how your taste compares with the critics, the shows you split with them on, and more.`;
}

// ── Day 0: the six welcomes ───────────────────────────────────────────────

/**
 * Path A: Scorecard already open (3+ in Seen).
 * @param {{firstName?:string, email?:string, stopUrl:string, ratedCount:number,
 *   critics: null | {comparable:number, aligned:number, alignment:number, label:string},
 *   split: null | {title,slug,thumb,stars,criticScore}, rated: Array}} d
 */
function welcomeA(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. Your Scorecard is open`;
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_RATER))];
  let preheader;
  if (d.critics && d.critics.comparable >= 5) {
    const pct = Math.round(d.critics.alignment * 100);
    preheader = `${plural(d.ratedCount, 'show', 'shows')} rated. ${d.critics.label}.`;
    rows.push(p(`You've already rated ${plural(d.ratedCount, 'show', 'shows')}, which is enough to open your Scorecard. Here's a peek:`));
    rows.push(numbers([[String(d.ratedCount), 'shows rated'], [`${pct}%`, 'in step with the critics'], [`${d.critics.aligned} of ${d.critics.comparable}`, 'line up']]));
    rows.push(p(`Your Scorecard says <b style="color:#fff;">${esc(d.critics.label)}</b>.`));
    if (d.split) {
      rows.push(p('Your biggest split so far:'));
      rows.push(card([showRow(d.split, [esc(youVsCriticsLine(d.split))])]));
    }
  } else {
    preheader = `${plural(d.ratedCount, 'show', 'shows')} rated, next to the critics' scores.`;
    rows.push(p(`You've already rated ${plural(d.ratedCount, 'show', 'shows')}, which is enough to open your Scorecard. Here's how they line up with the critics:`));
    rows.push(card(d.rated.slice(0, 5).map(r => showRow(r, [esc(youVsCriticsLine(r))]))));
    const toGo = Math.max(0, 5 - (d.critics ? d.critics.comparable : 0));
    if (toGo > 0) rows.push(p(`Rate ${plural(toGo, 'more show', 'more shows')} and the Scorecard adds how often you agree with the critics.`, { size: 14, color: 'rgba(255,255,255,0.7)' }));
  }
  rows.push(button('See your Scorecard', SCORECARD_URL));
  rows.push(orLink('see the best shows on Broadway right now', BEST_NOW_URL));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path B: rated 1 or 2. */
function welcomeB(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. Here's how you compare with the critics`;
  const n = d.rated.length;
  const preheader = n === 1 ? 'Your first rating, next to the critics\' score.' : `Your first ${n} ratings, next to the critics' scores.`;
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_RATER))];
  rows.push(p(n === 1 ? "Here's how your first rating lines up with the critics:" : `Here's how your first ${n === 2 ? 'two' : n} ratings line up with the critics:`));
  rows.push(card(d.rated.map(r => showRow(r, [esc(youVsCriticsLine(r))]))));
  const prog = scorecardProgress(d.seenCount);
  if (prog) rows.push(p(esc(prog)));
  rows.push(button("Rate another show I've seen", FIND_SHOW_URL));
  rows.push(orLink('see the best shows on Broadway right now', BEST_NOW_URL));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path C: saved shows to see, rated nothing. */
function welcomeC(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. Here's your To See list`;
  const preheader = 'What critics and audiences said, and the cheapest way in.';
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_SHORT))];
  rows.push(p("Here's what's on your To See list, with what the critics and audiences thought and the cheapest way to get in:"));
  rows.push(card(d.want.slice(0, 5).map(s => showRow(s, [infoLine(s), dealLine(s)]))));
  if (d.want.length > 5) rows.push(p(`<a href="${esc(TO_SEE_URL)}" style="color:${GOLD};">See all ${d.want.length} on your list</a>`, { size: 14 }));
  rows.push(p(d.showUpdatesOn
    ? "I'll email you on Thursdays when there's news on these shows, like new reviews, a lottery or a closing date. And if you're still deciding, here's what's closing soon, so you don't miss something good."
    : "If you're still deciding, here's what's closing soon, so you don't miss something good."));
  rows.push(button("See what's closing soon", CLOSING_SOON_URL));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path D: marked shows as Seen without stars. */
function welcomeD(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. How were they?`;
  const n = d.seen.length;
  const preheader = n === 1 ? 'You marked a show as seen.' : `You marked ${n} shows as seen.`;
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_SHORT))];
  // Rating a Seen-without-stars show adds a diary row only when it is not one
  // already (seenAddable); the Scorecard counts diary rows.
  const addable = typeof d.seenAddable === 'number' ? d.seenAddable : n;
  const left = Math.max(0, MIN_ENTRIES_FOR_STATS - d.seenCount);
  const prog = left === 0 ? null
    : addable >= left ? `Rate ${left === n ? (n === 1 ? 'it' : `these ${n}`) : plural(left, 'of them', 'of them')} and your Scorecard opens.`
      : scorecardProgress(d.seenCount + addable);
  rows.push(p(`You marked ${n === 1 ? 'this' : 'these'} as seen. Tap a star to remember how you felt about ${n === 1 ? 'it' : 'them'}.`));
  rows.push(card(d.seen.slice(0, 4).map(s => `${showRow(s, [esc(s.venue || '')])}${starRow(s.slug)}`)));
  if (prog) rows.push(p(esc(prog), { size: 14, color: 'rgba(255,255,255,0.7)' }));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path E: saved nothing, looked at shows. */
function welcomeE(d) {
  const name = d.firstName ? `, ${d.firstName}` : '';
  const subject = `Welcome${name}. The shows you were looking at`;
  const preheader = 'What the critics said, and the cheapest way to see them.';
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_SHORT))];
  rows.push(p("Here are the shows you looked at, with what the critics thought and the cheapest way in. Save any you're thinking about and I'll keep track of them for you:"));
  rows.push(card(d.viewed.slice(0, 4).map(s => `${showRow(s, [infoLine(s), dealLine(s)])}${saveButton(s.slug)}`)));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path F: nothing we can see. */
function welcomeF(d) {
  const subject = 'Welcome to Broadway Scorecard';
  const preheader = "What's the last show you saw?";
  const rows = [p(esc(hello(d.firstName))), p(esc(INTRO_SHORT))];
  rows.push(p("Quick way to start: what's the last show you saw? Search for it, give it some stars, and you'll see how your take lines up with the critics'."));
  rows.push(button('Find the last show I saw', FIND_SHOW_URL));
  rows.push(orLink('see the best shows on Broadway right now', BEST_NOW_URL));
  rows.push(p(esc(CLOSE)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

const WELCOME_BUILDERS = { A: welcomeA, B: welcomeB, C: welcomeC, D: welcomeD, E: welcomeE, F: welcomeF };

// ── Day 2: the plain note ─────────────────────────────────────────────────

/** Plain text on purpose: it should read like a note from a person. */
function plainNote({ subject, preheader, paragraphs, email, stopUrl }) {
  const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:16px;font-family:${FONT};font-size:15px;line-height:1.6;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;opacity:0;">${esc(preheader)}</div>
<div style="max-width:560px;">
${paragraphs.map(x => `<p style="margin:0 0 14px;">${x}</p>`).join('\n')}
<p style="margin:24px 0 0;font-size:12px;color:#777;">You're getting this because you made a Broadway Scorecard account${email ? ` with ${esc(email)}` : ''}. <a href="${esc(stopUrl)}" style="color:#777;">Stop these getting-started emails</a></p>
</div></body></html>`;
  const text = `${paragraphs.map(x => x.replace(/<br>/g, '\n').replace(/<[^>]+>/g, '')).join('\n\n')}\n\n--\nYou're getting this because you made a Broadway Scorecard account. Stop these getting-started emails: ${stopUrl}\n`;
  return { subject, preheader, html, text };
}

function noteQuestion(d) {
  return plainNote({
    subject: 'Quick question',
    preheader: 'What would make Broadway Scorecard more useful to you?',
    paragraphs: [
      esc(hello(d.firstName)),
      "You signed up for Broadway Scorecard a couple of days ago, and I'd love to know what you think so far.",
      'What would make it more useful to you? A feature you wish it had, something that confused you, a show you think I got wrong. Anything.',
      'Just hit reply. It comes straight to my inbox and I read every one.',
      'Thanks,<br>Tom',
    ],
    email: d.email, stopUrl: d.stopUrl,
  });
}

function noteFound(d) {
  return plainNote({
    subject: 'Did you find what you were looking for?',
    preheader: 'Quick question from Tom.',
    paragraphs: [
      esc(hello(d.firstName)),
      'You signed up for Broadway Scorecard a couple of days ago. Did you find the show you were looking for?',
      "If not, hit reply and tell me what you were after. It comes straight to my inbox, and if something's missing from the site I'd like to know.",
      'Thanks,<br>Tom',
    ],
    email: d.email, stopUrl: d.stopUrl,
  });
}

// ── Day 10 ────────────────────────────────────────────────────────────────

/**
 * Raters whose Scorecard moved since the welcome.
 * @param {{firstName, email, stopUrl, ratedCount, wantCount, critics, split, added: string[]}} d
 */
function day10Scorecard(d) {
  const subject = d.firstName ? `Your Scorecard, ${d.firstName}` : 'Your Scorecard';
  const rows = [p(esc(hello(d.firstName))), p("Here's your Scorecard after your first week and a half:")];
  const nums = [[String(d.ratedCount), 'shows rated']];
  let preheader = `${plural(d.ratedCount, 'show', 'shows')} rated.`;
  if (d.critics && d.critics.comparable >= 5) {
    nums.push([`${d.critics.aligned} of ${d.critics.comparable}`, 'line up with the critics']);
    preheader = `${plural(d.ratedCount, 'show', 'shows')} rated. In step with the critics on ${d.critics.aligned} of them.`;
  }
  if (d.wantCount) nums.push([String(d.wantCount), 'on your To See list']);
  rows.push(numbers(nums));
  if (d.critics && d.critics.comparable >= 5) {
    const added = d.added && d.added.length ? ` Since last time you added ${esc(listTitles(d.added))}.` : '';
    rows.push(p(`Your Scorecard says <b style="color:#fff;">${esc(d.critics.label)}</b> (${Math.round(d.critics.alignment * 100)}%).${added}`));
  } else if (d.added && d.added.length) {
    rows.push(p(`Since last time you added ${esc(listTitles(d.added))}.`));
  }
  if (d.split) {
    rows.push(p('Your biggest split with the critics:'));
    rows.push(card([showRow(d.split, [esc(youVsCriticsLine(d.split))])]));
  }
  rows.push(button('See your Scorecard', SCORECARD_URL));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

/** Path E: real news on a show they looked at. items: [{show, news}] */
function day10News(d) {
  const first = d.items[0];
  const subject = d.items.length === 1 ? `News on ${first.show.title}` : 'News on shows you looked at';
  const preheader = `${first.show.title}: ${first.news}`;
  const rows = [p(esc(hello(d.firstName))), p(d.items.length === 1 ? 'Quick update on a show you looked at:' : 'Quick update on some shows you looked at:')];
  rows.push(card(d.items.slice(0, 3).map(({ show, news }) => `${showRow(show, [`<span style="color:${GOLD};font-weight:600;">${esc(news)}</span>`, dealLine(show)])}${saveButton(show.slug)}`)));
  return finish({ subject, preheader, rows, email: d.email, stopUrl: d.stopUrl });
}

function listTitles(titles) {
  if (titles.length <= 1) return titles[0] || '';
  if (titles.length === 2) return `${titles[0]} and ${titles[1]}`;
  return `${titles.slice(0, -1).join(', ')} and ${titles[titles.length - 1]}`;
}

module.exports = {
  WELCOME_BUILDERS, welcomeA, welcomeB, welcomeC, welcomeD, welcomeE, welcomeF,
  noteQuestion, noteFound, day10Scorecard, day10News,
  MIN_ENTRIES_FOR_STATS, SCORECARD_URL, FIND_SHOW_URL, BEST_NOW_URL, CLOSING_SOON_URL,
  starsText, listTitles,
};
