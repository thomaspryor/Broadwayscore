// One-off reader email: the aggregated critics' Best of <year> lists page, with Broadway Scorecard's own
// Overall Top 5 at the bottom (BRO-10337, owner Jan 1 2027).
//
// NEVER SENDS to readers. --draft creates or updates an UNSENT Resend broadcast draft (resend-draft-upsert.js:
// GET, then PATCH or POST /broadcasts, never /send); the owner sends it by hand (CLAUDE.md §17).
//
// Usage: node scripts/newsletter/best-of-lists-email.mjs --out=<html file> [--draft] [--help]
// The list comes from data/collections.json; our own Top 5 is read off the live /best-of-<year> page, so the
// email always shows what the site shows.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const { tallyCollection } = require('../lib/collection-tally');
const { TOKENS, esc, wordmark, sectionHeading, sectionCard, sectionWrap, posterImg, scoreBadge, categoryBadge, button } = require('../lib/email-components');
const { buildFromAddress, buildReplyToAddress, buildPreferenceLinksHtml } = require('../lib/email-templates');
const { buildAppStoreFooterRowHtml } = require('../lib/app-store-email');
const { applyUtm } = require('../lib/email-utm');
const { topicIdFor } = require('../../src/lib/email-topics.js');
const { upsertBroadcastDraft, makeResendRequest } = require('../lib/resend-draft-upsert');

const SITE = 'https://broadwayscorecard.com';
const YEAR = 2026;
const SLUG = `best-of-${YEAR}`;
const LIST_URL = `${SITE}/collections/${SLUG}`;
const OURS_URL = `${SITE}/${SLUG}`;
const GENERAL_AUDIENCE_ID = '472ec5ef-d7cc-4c48-8007-c0a6a302e7a4';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** Our Overall Top 5 from the live page's HTML. Throws unless it finds exactly five full rows. */
export function parseOverallTopFive(rawHtml, year = YEAR) {
  const html = rawHtml.replace(/<!--.*?-->/gs, ''); // React splits text nodes with comments
  const start = html.indexOf(`Overall Top 5 of ${year}</h2>`);
  if (start < 0) throw new Error('Overall Top 5 heading not found on the page');
  const rows = [...html.slice(start).matchAll(/<a class="card[^"]*" href="\/show\/([^"?#]+)">(.*?)<\/a>/gs)].slice(0, 5).map(([, slug, row]) => ({
    slug,
    rank: Number((row.match(/tabular-nums">(\d+)<\/div>/) || [])[1]),
    overall: Number((row.match(/>Overall<\/span><span[^>]*>(\d+)<\/span>/) || [])[1]),
  }));
  if (rows.length !== 5 || rows.some((r) => !r.rank || !r.overall)) {
    throw new Error(`Could not read five complete rows from the Overall Top 5: ${JSON.stringify(rows)}`);
  }
  return rows;
}

// Same rounding as the page a reader taps through to (src/app/collections/[slug]/page.tsx fmtPoints).
const fmtPoints = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''));

const P = (html, extra = '') => `<p style="margin:0 0 14px;font-family:${FONT};font-size:16px;line-height:1.5;color:${TOKENS.text};${extra}">${html}</p>`;

function row({ rank, show, href, title, sub, right, last }) {
  const border = last ? '' : `border-bottom:1px solid ${TOKENS.borderSubtle};`;
  const cell = `padding:10px 0;vertical-align:middle;font-family:${FONT};${border}`;
  const pill = show && show.category === 'off-broadway' ? `<div style="padding-top:6px;">${categoryBadge('off-broadway')}</div>` : '';
  return `<tr><td width="28" style="width:28px;${cell}font-size:18px;font-weight:700;color:#ffffff;">${rank}</td>`
    + `<td width="60" style="width:60px;${cell}">${posterImg(show, { width: 48, href })}</td>`
    + `<td style="${cell}"><a href="${esc(href)}" style="font-size:16px;line-height:1.3;font-weight:700;color:#ffffff;text-decoration:none;">${esc(title)}</a>`
    + `${sub ? `<div style="padding-top:3px;font-size:13px;line-height:1.4;color:${TOKENS.textMuted};">${sub}</div>` : ''}${pill}</td>`
    + `<td align="right" width="${sub === undefined ? 56 : 92}" style="width:${sub === undefined ? 56 : 92}px;padding-left:8px;${cell}">${right}</td></tr>`;
}
const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join('')}</table>`;

export function buildBestOfListsEmail({ lists, shows, ours }) {
  const byId = new Map(shows.map((s) => [s.id, s]));
  const bySlug = new Map(shows.map((s) => [s.slug, s]));
  const t = tallyCollection(lists);
  const ones = (r) => Object.values(r.ranks).filter((x) => x === 1).length;
  const single = t.rows.filter((r) => r.count === 1).length;
  const top = t.rows.slice(0, 10);
  const showOf = (r) => {
    const show = byId.get(r.showId);
    if (!show) throw new Error(`"${r.title}" has no show page, so the email cannot link it`);
    return show;
  };
  const winner = showOf(top[0]).title;
  // The most No. 1 picks, named only when one show leads outright and it isn't the winner.
  const byOnes = [...t.rows].sort((a, b) => ones(b) - ones(a));
  const mostOnes = byOnes[0] !== top[0] && byOnes[0].count < top[0].count && ones(byOnes[0]) > ones(byOnes[1]) ? byOnes[0] : null;

  const listRows = top.map((r, i) => {
    const show = showOf(r);
    const n = ones(r);
    return row({
      rank: t.rows.filter((x) => x.points > r.points).length + 1, show, // ties share a place, as on the page
      href: `${SITE}/show/${show.slug}`, title: show.title, last: i === top.length - 1,
      sub: n ? `#1 on ${n} list${n > 1 ? 's' : ''}` : '',
      right: `<div style="white-space:nowrap;font-size:22px;line-height:1.15;font-weight:700;color:${TOKENS.brand};">${fmtPoints(r.points)}<span style="font-size:13px;font-weight:400;"> pts</span></div>`
        + `<div style="white-space:nowrap;padding-top:2px;font-size:16px;line-height:1.3;font-weight:700;color:#ffffff;">${r.count} list${r.count > 1 ? 's' : ''}</div>`,
    });
  });
  const ourRows = ours.map((o, i) => {
    const show = bySlug.get(o.slug);
    if (!show) throw new Error(`No show for ${o.slug}`);
    return row({
      rank: o.rank, show, href: `${SITE}/show/${show.slug}`, title: show.title, last: i === ours.length - 1,
      // No critics/audience split here: rounded parts beside a rounded average read as a mistake (87 + 90 = 88).
      right: scoreBadge(o.overall, 'broadway', { size: 44 }),
    });
  });

  const subject = `${t.listCount} "Best Theater of ${YEAR}" lists, added up`;
  const preheader = `${winner} came out on top. ${single} of the ${t.showCount} shows named are on just one list.`;
  const onesLine = mostOnes
    ? ` ${esc(showOf(mostOnes).title)} got the most #1s, with ${['zero', 'one', 'two', 'three', 'four', 'five'][ones(mostOnes)] || ones(mostOnes)}, but it's only on ${mostOnes.count} lists.`
    : '';
  const body = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:${TOKENS.surface};" bgcolor="${TOKENS.surface}">
<div style="display:none;max-height:0;overflow:hidden;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${TOKENS.surface}" style="background:${TOKENS.surface};"><tr><td align="center" style="padding:20px 12px 32px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;font-family:${FONT};">
<tr><td style="padding:0 4px 20px;">${wordmark({ href: SITE })}</td></tr>
<tr><td style="padding:0 4px;">
<h1 style="margin:0 0 12px;font-family:${FONT};font-size:26px;line-height:1.2;font-weight:700;color:#ffffff;">I added up ${t.listCount} "Best Theater of ${YEAR}" lists</h1>
${P(`I was curious which shows critics actually agreed on this year. So I took every list I could find, ${t.listCount} of them from ${t.outletCount} publications, and added them all up. <b style="color:#ffffff;">${esc(winner)}</b> came out on top.`)}
${P('Higher spots on a ranked list earn more points, and staff lists count half.', `margin-bottom:0;font-size:14px;color:${TOKENS.textMuted};`)}
</td></tr>
${sectionWrap(sectionHeading(`The critics' top 10 of ${YEAR}`, { href: LIST_URL }), sectionCard(table(listRows)))}
<tr><td style="padding:20px 4px 0;">
${P(`The thing that surprised me is how little they agree. ${t.showCount} different shows got named, and ${single} of them are on just one list.${onesLine}`)}
<div style="padding:4px 0 8px;">${button("See every critic's picks", LIST_URL)}</div>
</td></tr>
${sectionWrap(sectionHeading(`And our own Top 5 of ${YEAR}`, { href: OURS_URL }), `<p style="margin:0 0 12px;font-family:${FONT};font-size:14px;line-height:1.5;color:${TOKENS.textMuted};">Broadway shows that opened in ${YEAR}. Critic Score and audience score, weighted equally.</p>${sectionCard(table(ourRows), { seeAll: { label: 'See our critics, audience and Off-Broadway lists', href: OURS_URL } })}`)}
<tr><td style="padding:20px 4px 8px;">
${P('What would be on your list? Hit reply and tell me.')}
${P('Happy New Year,<br>Tom', 'margin-bottom:20px;')}
</td></tr>
${buildAppStoreFooterRowHtml('best_of_lists', { font: FONT })}
<tr><td style="padding:20px 4px 0;border-top:1px solid ${TOKENS.borderSubtle};"><p style="margin:0;font-family:${FONT};font-size:13px;line-height:1.6;color:rgba(255,255,255,0.6);">You're receiving this because you joined the email list at <a href="${SITE}" style="color:${TOKENS.brand};">Broadway Scorecard</a>.<br>${buildPreferenceLinksHtml('color:rgba(255,255,255,0.75);')}</p></td></tr>
</table></td></tr></table></body></html>`;
  const html = applyUtm(body, { campaign: `best-of-${YEAR}-lists`, source: 'newsletter', medium: 'email', listLink: true });
  return { subject, preheader, html, tally: t };
}

async function main() {
  const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').slice(n.length + 3);
  const out = arg('out');
  if (process.argv.includes('--help') || !out) {
    console.log('Usage: node scripts/newsletter/best-of-lists-email.mjs --out=<html file> [--draft]\nBuilds the one-off Best of lists email; --draft puts it in Resend UNSENT. Never sends.');
    process.exit(out ? 0 : 2);
  }
  const raw = JSON.parse(fs.readFileSync(new URL('../../data/shows.json', import.meta.url), 'utf8'));
  const lists = JSON.parse(fs.readFileSync(new URL('../../data/collections.json', import.meta.url), 'utf8')).collections[SLUG].lists;
  const [page, livePage] = await Promise.all([OURS_URL, LIST_URL].map(async (u) => {
    const r = await fetch(u, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`${u}: ${r.status}`);
    return r.text();
  }));
  const { subject, html, tally } = buildBestOfListsEmail({ lists, shows: raw.shows || raw, ours: parseOverallTopFive(page) });
  fs.writeFileSync(out, html);
  const live = Number((livePage.replace(/<!--.*?-->/g, '').match(/(\d+) (?:critics' )?lists\b/) || [])[1]);
  console.log(`Built ${out} (${Math.round(Buffer.byteLength(html) / 1024)} KB) | ${subject} | live page says ${live} lists`);
  if (!process.argv.includes('--draft')) return;
  // A reader taps through to the page: never draft numbers the page does not show yet.
  if (live !== tally.listCount) throw new Error(`Live page shows ${live} lists, the email ${tally.listCount}. Wait for the deploy.`);
  if (!process.env.RESEND_API_KEY) throw new Error('No RESEND_API_KEY');
  const r = await upsertBroadcastDraft({
    payload: {
      name: `Best of ${YEAR} critics' lists (one-off)`,
      audience_id: GENERAL_AUDIENCE_ID,
      topic_id: topicIdFor('weekly', 'broadway'),
      from: buildFromAddress('broadway'),
      reply_to: buildReplyToAddress(),
      subject,
      html,
    },
    request: makeResendRequest(process.env.RESEND_API_KEY),
  });
  if (r.action === 'skipped-sent') throw new Error(`This email was already ${r.sentStatus}; not drafting it again.`);
  console.log(`Draft ${r.action} (not sent): https://resend.com/broadcasts/${r.id}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
