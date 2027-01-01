// One-off reader email: the aggregated critics' Best of <year> lists page, with Broadway Scorecard's own
// three Top 5s below it, as on /best-of-<year> (BRO-10337, owner Jan 1 2027).
//
// NEVER SENDS to readers. --draft creates or updates an UNSENT Resend broadcast draft (resend-draft-upsert.js:
// GET, then PATCH or POST /broadcasts, never /send); the owner sends it by hand (CLAUDE.md §17).
//
// Usage: node scripts/newsletter/best-of-lists-email.mjs --out=<html file> [--draft [--base=<pulled json>]] [--help]
//        node scripts/newsletter/best-of-lists-email.mjs --pull=<json file>   (read the draft, change nothing)
// The list comes from data/collections.json; our own Top 5s are read off the live /best-of-<year> page, so the
// email always shows what the site shows.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { isMainModule } from '../lib/is-main-module.mjs';

const require = createRequire(import.meta.url);
const { tallyCollection } = require('../lib/collection-tally');
const { TOKENS, esc, wordmark, sectionHeading, sectionCard, sectionWrap, posterImg, scoreBadge, audienceGrade, categoryBadge, formatPill, productionPill, button } = require('../lib/email-components');
const { buildFromAddress, buildReplyToAddress, buildPreferenceLinksHtml } = require('../lib/email-templates');
const { buildAppStoreFooterRowHtml } = require('../lib/app-store-email');
const { applyUtm } = require('../lib/email-utm');
const { topicIdFor } = require('../../src/lib/email-topics.js');
const { upsertBroadcastDraft, makeResendRequest, splitBroadcastsByName, RESEND_BROADCASTS_URL, RESEND_BROADCASTS_LIST_URL } = require('../lib/resend-draft-upsert');

const SITE = 'https://broadwayscorecard.com';
const YEAR = 2026;
const SLUG = `best-of-${YEAR}`;
const LIST_URL = `${SITE}/collections/${SLUG}`;
const OURS_URL = `${SITE}/${SLUG}`;
const GENERAL_AUDIENCE_ID = '472ec5ef-d7cc-4c48-8007-c0a6a302e7a4';
const DRAFT_NAME = `Best of ${YEAR} critics' lists (one-off)`;
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

const OUR_LISTS = [
  { key: 'critics', heading: `Critics' Top 5 of ${YEAR}`, note: 'Ranked by Critic Score.' },
  { key: 'audience', heading: `Audiences' Top 5 of ${YEAR}`, note: 'Ranked by audience score.' },
  { key: 'overall', heading: `Overall Top 5 of ${YEAR}`, note: 'Critic Score and audience score, weighted equally.' },
];

/** Our three Top 5s from the live page's HTML, in the page's order. Throws unless each has exactly five full rows. */
export function parseOurTopFives(rawHtml) {
  const html = rawHtml.replace(/<!--.*?-->/gs, '').replace(/&#x27;/g, "'"); // React splits text nodes with comments
  return Object.fromEntries(OUR_LISTS.map(({ key, heading }) => {
    const start = html.indexOf(`${heading}</h2>`);
    if (start < 0) throw new Error(`${heading}: heading not found on the page`);
    const next = html.indexOf('</h2>', start + heading.length + 5);
    const section = html.slice(start, next < 0 ? undefined : next);
    const rows = [...section.matchAll(/<a class="card[^"]*" href="\/show\/([^"?#]+)">(.*?)<\/a>/gs)].map(([, slug, row]) => {
      const num = (re) => Number((row.match(re) || [])[1]);
      const split = row.match(/Critics\s(\d+) · Audience\s(\d+)/) || [];
      return {
        slug,
        rank: num(/tabular-nums">(\d+)<\/div>/),
        revival: />REVIVAL</.test(row),
        ...(key === 'critics' && { score: num(/>Critics<\/span><div[^>]*>(\d+)<\/div>/) }),
        ...(key === 'audience' && { score: num(/Audience grade [^>]*>[^<]*<\/div><span[^>]*>([\d.]+)<\/span>/), grade: (row.match(/aria-label="Audience grade ([^"]+)"/) || [])[1] }),
        ...(key === 'overall' && { score: num(/>Overall<\/span><span[^>]*>(\d+)<\/span>/), critics: Number(split[1]), audience: Number(split[2]) }),
      };
    });
    const whole = (r) => r.rank && r.score && (key !== 'audience' || r.grade) && (key !== 'overall' || (r.critics && r.audience));
    if (rows.length !== 5 || !rows.every(whole)) throw new Error(`${heading}: could not read five complete rows: ${JSON.stringify(rows)}`);
    return [key, rows];
  }));
}

// Same rounding as the page a reader taps through to (src/app/collections/[slug]/page.tsx fmtPoints).
const fmtPoints = (n) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0$/, ''));

const P = (html, extra = '') => `<p style="margin:0 0 14px;font-family:${FONT};font-size:16px;line-height:1.5;color:${TOKENS.text};${extra}">${html}</p>`;

function row({ rank, show, href, title, sub, right, last, pills = '', rightWidth = 92, rightAlign = 'right' }) {
  const border = last ? '' : `border-bottom:1px solid ${TOKENS.borderSubtle};`;
  const cell = `padding:10px 0;vertical-align:middle;font-family:${FONT};${border}`;
  const tags = pills || (show && show.category === 'off-broadway' ? categoryBadge('off-broadway') : '');
  const pill = tags ? `<div style="padding-top:6px;line-height:22px;">${tags}</div>` : '';
  const note = sub ? `<div style="padding-top:3px;font-size:13px;line-height:1.4;color:${TOKENS.textMuted};">${sub}</div>` : '';
  return `<tr><td width="28" style="width:28px;${cell}font-size:18px;font-weight:700;color:#ffffff;">${rank}</td>`
    + `<td width="60" style="width:60px;${cell}">${posterImg(show, { width: 48, href })}</td>`
    + `<td style="${cell}"><a href="${esc(href)}" style="font-size:16px;line-height:1.3;font-weight:700;color:#ffffff;text-decoration:none;">${esc(title)}</a>`
    + `${pills ? pill + note : note + pill}</td>` // our rows follow the page: pills, then the split
    + `<td align="${rightAlign}" width="${rightWidth}" style="width:${rightWidth}px;padding-left:8px;text-align:${rightAlign};${cell}">${right}</td></tr>`;
}
const table = (rows) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows.join('')}</table>`;

/** A color mixed toward the card background: a fade every mail app shows, unlike opacity or gradients on text. */
function fade(hex, keep) {
  const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const bg = rgb(TOKENS.surfaceRaised);
  return `#${rgb(hex).map((c, i) => Math.round(c * keep + bg[i] * (1 - keep)).toString(16).padStart(2, '0')).join('')}`;
}

// The list fades out after the top 10 and the last row is cut off; every part of it opens the full list (owner, Jan 1 2027).
const TEASER_KEEP = [0.5, 0.26, 0.12];
function teaserRow({ rank, show, title, points, count, keep, cut }) {
  const c = (hex) => `color:${fade(hex, keep)};`;
  const cell = `padding:10px 0;vertical-align:middle;font-family:${FONT};`;
  const poster = posterImg(show, { width: 48, href: LIST_URL }).replace('<img ', '<img class="fade" ').replace('display:block;width', `opacity:${keep};display:block;width`);
  const tr = `<tr><td width="28" style="width:28px;${cell}font-size:18px;font-weight:700;${c('#ffffff')}">${rank}</td><td width="60" style="width:60px;${cell}">${poster}</td>`
    + `<td style="${cell}"><a href="${LIST_URL}" style="font-size:16px;line-height:1.3;font-weight:700;text-decoration:none;${c('#ffffff')}">${esc(title)}</a></td>`
    + `<td align="right" width="92" style="width:92px;padding-left:8px;${cell}"><div style="white-space:nowrap;font-size:22px;line-height:1.15;font-weight:700;${c(TOKENS.brand)}">${points}<span style="font-size:13px;font-weight:400;"> pts</span></div>`
    + `<div style="white-space:nowrap;padding-top:2px;font-size:16px;line-height:1.3;font-weight:700;${c('#ffffff')}">${count} list${count > 1 ? 's' : ''}</div></td></tr>`;
  return cut ? `<div style="height:46px;max-height:46px;overflow:hidden;">${table([tr])}</div>` : table([tr]);
}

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

  const placeOf = (r) => t.rows.filter((x) => x.points > r.points).length + 1; // ties share a place, as on the page
  const more = t.rows.slice(10, 10 + TEASER_KEEP.length);
  const teaser = more.map((r, i) => teaserRow({
    rank: placeOf(r), show: byId.get(r.showId), title: byId.get(r.showId)?.title || r.title,
    points: fmtPoints(r.points), count: r.count, keep: TEASER_KEEP[i], cut: i === more.length - 1,
  })).join('');
  const listRows = top.map((r, i) => {
    const show = showOf(r);
    const n = ones(r);
    return row({
      rank: placeOf(r), show,
      href: `${SITE}/show/${show.slug}`, title: show.title, last: i === top.length - 1,
      sub: n ? `#1 on ${n} list${n > 1 ? 's' : ''}` : '',
      right: `<div style="white-space:nowrap;font-size:22px;line-height:1.15;font-weight:700;color:${TOKENS.brand};">${fmtPoints(r.points)}<span style="font-size:13px;font-weight:400;"> pts</span></div>`
        + `<div style="white-space:nowrap;padding-top:2px;font-size:16px;line-height:1.3;font-weight:700;color:#ffffff;">${r.count} list${r.count > 1 ? 's' : ''}</div>`,
    });
  });
  // The page's three lists, in its order, each with its own kind of score (owner, Jan 1 2027).
  const label = (text) => `<div style="padding-bottom:4px;font-size:10px;line-height:1.2;font-weight:600;letter-spacing:0.04em;color:${TOKENS.textMuted};">${text}</div>`;
  const ourScore = {
    critics: (o) => `${label('CRITICS')}${scoreBadge(o.score, 'broadway', { size: 48 })}`,
    audience: (o) => {
      const g = audienceGrade(o.score);
      return `${label('AUDIENCE')}<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center"><tr><td width="48" height="48" align="center" bgcolor="${g.color}" style="width:48px;height:48px;border-radius:12px;background:${g.color};color:${g.textColor};font-family:${FONT};font-size:21px;font-weight:700;">${esc(o.grade)}</td></tr></table>`
        + `<div style="padding-top:3px;font-size:13px;line-height:1.2;font-weight:700;color:#ffffff;">${o.score.toFixed(1)}</div>`;
    },
    overall: (o) => `${label('OVERALL')}<div style="font-size:26px;line-height:1.1;font-weight:700;color:#FFD700;">${o.score}</div>`,
  };
  const ourSections = OUR_LISTS.map(({ key, heading, note }) => {
    const rows = ours[key].map((o, i) => {
      const show = bySlug.get(o.slug);
      if (!show) throw new Error(`No show for ${o.slug}`);
      return row({
        rank: o.rank, show, href: `${SITE}/show/${show.slug}`, title: show.title, last: i === ours[key].length - 1,
        pills: `${formatPill(show.type)} ${productionPill(o.revival)}`,
        sub: key === 'overall' ? `Critics ${o.critics} · Audience ${o.audience}` : '',
        right: ourScore[key](o), rightWidth: 64, rightAlign: 'center',
      });
    });
    return sectionWrap(
      `${sectionHeading(heading, { href: OURS_URL })}<div style="padding-top:4px;font-family:${FONT};font-size:14px;line-height:1.4;color:${TOKENS.textMuted};">${note}</div>`,
      sectionCard(table(rows)),
    );
  }).join('\n');

  const subject = `${t.listCount} "Best of ${YEAR}" lists, one clear winner`;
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
<h1 style="margin:0 0 12px;font-family:${FONT};font-size:26px;line-height:1.2;font-weight:700;color:#ffffff;">${t.listCount} "Best Theater of ${YEAR}" lists</h1>
${P(`I was curious which shows critics actually agreed were standouts this year. So I took every list I could find, ${t.listCount} of them from ${t.outletCount} publications, and added them all up. See if you missed any gems! And happy new year!`)}
${P('Higher spots on a ranked list earn more points, and staff lists count half.', `margin-bottom:0;font-size:14px;color:${TOKENS.textMuted};`)}
</td></tr>
${sectionWrap(sectionHeading(`The critics' top 10 of ${YEAR}`, { href: LIST_URL }), sectionCard(`${table(listRows)}${teaser}<div style="padding:10px 0 16px;text-align:center;">${button(`See all ${t.showCount} shows`, LIST_URL)}</div>`))}
<tr><td style="padding:20px 4px 0;">
${P(`${t.showCount} different shows got named, and ${single} of them are on just one list.${onesLine}`)}
</td></tr>
<tr><td style="padding:24px 4px 0;">
<h2 style="margin:0 0 6px;font-family:${FONT};font-size:22px;line-height:1.25;font-weight:700;color:#ffffff;">And our own Top 5s of ${YEAR}</h2>
${P(`Broadway shows that opened in ${YEAR}.`, `margin-bottom:0;font-size:14px;color:${TOKENS.textMuted};`)}
</td></tr>
${ourSections}
<tr><td align="center" style="padding:24px 4px 28px;text-align:center;">${button(`See all ${t.showCount} shows`, LIST_URL)}</td></tr>
${buildAppStoreFooterRowHtml('best_of_lists', { font: FONT })}
<tr><td style="padding:20px 4px 0;border-top:1px solid ${TOKENS.borderSubtle};"><p style="margin:0;font-family:${FONT};font-size:13px;line-height:1.6;color:rgba(255,255,255,0.6);">You're receiving this because you joined the email list at <a href="${SITE}" style="color:${TOKENS.brand};">Broadway Scorecard</a>.<br>${buildPreferenceLinksHtml('color:rgba(255,255,255,0.75);')}</p></td></tr>
</table></td></tr></table></body></html>`;
  const html = applyUtm(body, { campaign: `best-of-${YEAR}-lists`, source: 'newsletter', medium: 'email', listLink: true });
  return { subject, preheader, html, tally: t };
}

/** The unsent draft as it stands in Resend, with any wording the owner typed there. Read only. */
async function readDraft(request) {
  const { draft, sent } = splitBroadcastsByName(await request('GET', RESEND_BROADCASTS_LIST_URL), DRAFT_NAME);
  if (sent.length) throw new Error(`This email was already ${sent[0].status}.`);
  if (!draft) throw new Error('No unsent draft found');
  return request('GET', `${RESEND_BROADCASTS_URL}/${draft.id}`);
}

/** What differs between the copy --pull saved and the draft as it stands now. Every field --draft would overwrite. */
export function draftDrift(base, now) {
  const fields = ['html', 'subject', 'from', 'reply_to', 'audience_id', 'topic_id'];
  return base ? fields.filter((f) => JSON.stringify(base[f]) !== JSON.stringify(now[f])) : ['no --base given'];
}

async function main() {
  const pull = (process.argv.find((a) => a.startsWith('--pull=')) || '').slice(7);
  if (pull) {
    const d = await readDraft(makeResendRequest(process.env.RESEND_API_KEY));
    fs.writeFileSync(pull, JSON.stringify(d, null, 2));
    console.log(`Saved the ${d.status} (${d.subject}) to ${pull}`);
    return;
  }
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
  const { subject, html, tally } = buildBestOfListsEmail({ lists, shows: raw.shows || raw, ours: parseOurTopFives(page) });
  fs.writeFileSync(out, html);
  const live = Number((livePage.replace(/<!--.*?-->/g, '').match(/(\d+) (?:critics' )?lists\b/) || [])[1]);
  console.log(`Built ${out} (${Math.round(Buffer.byteLength(html) / 1024)} KB) | ${subject} | live page says ${live} lists`);
  if (!process.argv.includes('--draft')) return;
  // A reader taps through to the page: never draft numbers the page does not show yet.
  if (live !== tally.listCount) throw new Error(`Live page shows ${live} lists, the email ${tally.listCount}. Wait for the deploy.`);
  if (!process.env.RESEND_API_KEY) throw new Error('No RESEND_API_KEY');
  const request = makeResendRequest(process.env.RESEND_API_KEY);
  // The owner edits wording in Resend. Replace the draft only when it is still the copy --pull saved (and someone read).
  const base = arg('base');
  const existing = await readDraft(request).catch((e) => { if (e.message === 'No unsent draft found') return null; throw e; });
  const changed = existing ? draftDrift(base ? JSON.parse(fs.readFileSync(base, 'utf8')) : null, existing) : [];
  if (changed.length) {
    throw new Error(`The draft in Resend is not the copy in --base (${changed.join(', ')}). Run --pull, carry over any change made there, then pass it as --base.`);
  }
  const r = await upsertBroadcastDraft({
    payload: {
      name: DRAFT_NAME,
      audience_id: GENERAL_AUDIENCE_ID,
      topic_id: topicIdFor('weekly', 'broadway'),
      from: buildFromAddress('broadway'),
      reply_to: buildReplyToAddress(),
      subject,
      html,
    },
    request,
  });
  if (r.action === 'skipped-sent') throw new Error(`This email was already ${r.sentStatus}; not drafting it again.`);
  console.log(`Draft ${r.action} (not sent): https://resend.com/broadcasts/${r.id}`);
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
