'use strict';
/**
 * Owner emails drawn from the saved dashboard page (BRO-9749).
 *
 * Nothing here computes a business number: each email picks cards by id from the same view the
 * page draws, so the email and /admin/dashboard can never disagree. A card that is missing is left
 * out (optional sources come and go); the cards in `must` are the email's reason to exist, so
 * without one of them the build throws and nothing is sent.
 */
const { escapeHtml, FONT } = require('../email-templates');
const { enforceTypeFloor } = require('../email-type-floor');

const URL = 'https://broadwayscorecard.com/admin/dashboard';
const INK = '#111827'; const GREY = '#6b7280'; const LINE = '#e5e7eb';
const TONES = { good: '#047857', bad: '#b91c1c', warn: '#92400e', flat: GREY };
const SERIES = { c1: '#4f46e5', c2: '#0d9488', gray: '#9ca3af' };
const esc = (v) => escapeHtml(String(v == null ? '' : v));
const attr = (v) => esc(v).replace(/"/g, '&quot;');

/** Every card of a view by id (tiles and cards alike). */
const cardsOf = (view) => new Map(view.sections.flatMap((s) => [...(s.kpis || []), ...s.cards]).map((c) => [c.id, c]));

const pillText = (p) => (p ? `<span style="color:${TONES[p.tone] || GREY};font-weight:${p.tone === 'flat' ? 400 : 600};">${esc(p.t)}</span>` : '');
const para = (html, style = '') => `<p style="margin:0 0 10px;font-size:15px;line-height:1.5;${style}">${html}</p>`;
const h2 = (t) => `<h2 style="font-size:19px;line-height:1.3;margin:30px 0 4px;padding-top:14px;border-top:2px solid ${LINE};">${esc(t)}</h2>`;
const h3 = (t, sub) => `<h3 style="font-size:16px;margin:16px 0 ${sub ? 0 : 4}px;">${esc(t)}</h3>${sub ? `<p style="margin:0 0 4px;font-size:14px;color:${GREY};">${esc(sub)}</p>` : ''}`;

function tile(card, i, all) {
  const b = card.blocks[0];
  return `<div style="display:inline-block;box-sizing:border-box;width:${all.length === 3 ? 31.8 : 48.5}%;margin:0 1.5% 8px 0;padding:10px;border:1px solid ${LINE};border-radius:6px;background:#f9fafb;vertical-align:top;font-size:14px;line-height:1.35;min-height:${all.length === 3 ? 134 : 128}px;">`
    + `<div style="color:${GREY};">${esc(b.label)}</div><div style="font-size:24px;font-weight:700;color:${INK};margin:2px 0;">${esc(b.value)}</div>`
    + `${b.pills[0] ? `<div>${pillText(b.pills[0])}</div>` : ''}${b.lines[0] ? `<div style="color:${GREY};">${esc(b.lines[0])}</div>` : ''}</div>`;
}
const tiles = (list) => (list.length ? `<div style="font-size:0;margin:12px 0 4px;">${list.map(tile).join('')}</div>` : '');

function cell(c, i, tag = 'td') {
  const o = c && typeof c === 'object' ? c : { v: c };
  const right = i > 0;
  return `<${tag} style="padding:7px ${right ? 0 : 6}px 7px ${right ? 6 : 0}px;border-bottom:1px solid ${LINE};text-align:${right ? 'right' : 'left'};vertical-align:top;font-size:14px;line-height:1.35;font-weight:400;color:${INK};">${esc(o.v)}${o.s ? `<div style="font-size:14px;color:${GREY};${/^\$?[\d,.]+ to /.test(o.s) ? 'white-space:nowrap;' : ''}">${esc(o.s)}</div>` : ''}${o.p ? `<div>${pillText(o.p)}</div>` : ''}</${tag}>`;
}
function table(b, max) {
  const head = b.head.some(Boolean) ? `<tr>${b.head.map((h, i) => `<th style="padding:5px ${i ? 0 : 6}px 5px ${i ? 6 : 0}px;border-bottom:2px solid ${LINE};text-align:${i ? 'right' : 'left'};vertical-align:bottom;font-size:14px;color:${GREY};font-weight:600;">${esc(h)}</th>`).join('')}</tr>` : '';
  return `<table style="width:100%;border-collapse:collapse;margin:2px 0 10px;">${head}${b.rows.slice(0, max).map((r) => `<tr>${r.map((c, i) => cell(c, i, i ? 'td' : 'th')).join('')}</tr>`).join('')}</table>`;
}

/** The funnel as bars a mail client can draw: a table cell as wide as the step. */
function funnel(b) {
  return b.steps.map((s) => {
    const w = Math.max(1, Math.round(s.width * 100));
    return `<div style="margin:0 0 12px;"><table role="presentation" style="width:100%;border-collapse:collapse;"><tr><td style="padding:0;font-size:15px;font-weight:600;">${esc(s.label)}</td><td style="padding:0 0 0 8px;font-size:15px;text-align:right;white-space:nowrap;"><strong>${esc(s.now)}</strong> <span style="color:${GREY};">was ${esc(s.was)}</span></td></tr></table>`
      + `<table role="presentation" style="width:100%;border-collapse:collapse;margin:3px 0;"><tr><td style="width:${w}%;height:10px;padding:0;background:${SERIES.c1};font-size:0;line-height:0;">&nbsp;</td>${w < 100 ? `<td style="height:10px;padding:0;background:#eef2ff;font-size:0;line-height:0;">&nbsp;</td>` : ''}</tr></table>`
      + `<div style="font-size:14px;color:${GREY};">${esc(s.text.filter(Boolean).join(' '))}${s.pill ? ` &nbsp;${pillText(s.pill)}` : ''}</div></div>`;
  }).join('');
}

/** New and existing side by side, one row per measure, "before" beside the figure it belongs to. */
function split(b) {
  const [x, y] = b.items; const rows = [[esc('Commission'), x, y].map((i) => (typeof i === 'string' ? i : { v: i.value, s: i.sub.replace(/^commission, /, '') }))];
  x.rows.forEach(([label, v], i) => {
    if (label === 'Before') { const r = rows[rows.length - 1]; r[1].s = `was ${v}`; r[2].s = `was ${y.rows[i][1]}`; } else rows.push([label === '26 weeks' ? 'Per order, 26 weeks' : label, { v }, { v: y.rows[i][1] }]);
  });
  return table({ head: ['', x.label, y.label], rows });
}

const list = (items) => items.map((i) => `<div style="margin:0 0 12px;"><strong style="font-size:15px;">${esc(i.title)}</strong><div style="font-size:15px;line-height:1.5;margin-top:2px;">${esc(i.text)}</div></div>`).join('');

function block(b, { images = {}, id, max } = {}) {
  if (b.type === 'table') return table(b, max);
  if (b.type === 'funnel') return funnel(b);
  if (b.type === 'split') return split(b);
  if (b.type === 'list') return list(b.items);
  if (b.type === 'note') return para(`${esc(b.text)}${b.pill ? ` ${pillText(b.pill)}` : ''}`);
  if (b.type === 'chart') return images[id] ? `<p style="margin:4px 0 12px;"><img src="${attr(images[id])}" alt="${attr(b.label)}" width="360" style="width:100%;max-width:480px;height:auto;border:1px solid ${LINE};border-radius:6px;"></p>` : '';
  return '';
}

/** A card as an email section. A chart that could not be drawn is left out whole. */
function draw(card, opts = {}) {
  if (!card) return '';
  const body = card.blocks.filter((b) => !opts.only || opts.only.includes(b.type)).map((b) => block(b, { ...opts, id: card.id })).join('');
  if (!body) return '';
  const title = opts.title === undefined ? card.title : opts.title;
  return `${title ? h3(title, opts.sub === undefined ? card.sub : opts.sub) : ''}${card.stale ? para(esc(card.stale), `color:${TONES.warn};`) : ''}${body}`;
}

/** Chart.js source for QuickChart. Weekly charts mark last week by drawing it last, not by colour. */
function chartSource(b) {
  const money = b.fmt === 'usd' || b.fmt === 'usd2';
  const cfg = {
    type: 'bar',
    data: { labels: b.x, datasets: b.series.map((s) => ({ label: s.n, data: s.d, backgroundColor: SERIES[s.tone] || SERIES.c1 })) },
    options: {
      legend: { display: b.series.length > 1, position: 'bottom', labels: { boxWidth: 14, fontSize: 14, fontColor: INK } },
      scales: {
        xAxes: [{ stacked: true, ticks: { fontSize: 13, maxRotation: 0, autoSkip: true, maxTicksLimit: 5 }, gridLines: { display: false } }],
        yAxes: [{ stacked: true, ticks: { beginAtZero: true, precision: 0, fontSize: 13, maxTicksLimit: 5, callback: money ? '__USD__' : '__INT__' } }],
      },
    },
  };
  return JSON.stringify(cfg).replace('"__USD__"', 'function(v){return "$"+v.toLocaleString("en-US");}').replace('"__INT__"', 'function(v){return v.toLocaleString("en-US");}');
}

const wrap = (parts) => enforceTypeFloor(`<div style="font-family:${FONT};font-size:15px;line-height:1.5;color:${INK};max-width:640px;">${parts.filter(Boolean).join('')}</div>`);
const pick = (card, ids) => (card ? card.blocks[0].items.filter((i) => ids.includes(i.id)) : []);
const button = (hash) => `<p style="margin:26px 0 8px;"><a href="${URL}#${hash}" style="display:inline-block;padding:12px 18px;border-radius:6px;background:${SERIES.c1};color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;">Open the full dashboard</a></p>`;
const footer = (t) => `<p style="margin:12px 0 0;font-size:14px;color:${GREY};">${esc(t)}</p>`;

const monday = (end) => { const d = new Date(Date.parse(`${end}T12:00:00Z`) - 6 * 864e5); return d.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'UTC' }); };

const REVENUE = {
  key: 'revenue', from: 'BWSC Revenue', hash: 'cust',
  must: ['kpi-commission', 'kpi-orders', 'happened', 'new-existing', 'new-existing-week', 'funnel-week', 'funnel-steps'],
  charts: ['commission-by-type', 'orders-by-type'],
  subject: (c, end) => `Ticket revenue, week of ${monday(end)}: ${c.get('kpi-commission').blocks[0].value} from ${c.get('kpi-orders').blocks[0].value} orders`,
  body(c, view, images) {
    const g = (id) => c.get(id); const said = pick(g('happened'), ['week', 'month', 'funnel']); const lead = said.find((i) => i.id === 'week');
    const waiting = g('money-pending') && g('money-pending').blocks[0].rows.find((r) => r[2] === 'Pending');
    const next = pick(g('next'), ['market', 'strong-shows', 'weak-shows']);
    return [
      `<h1 style="font-size:22px;line-height:1.25;margin:0 0 8px;">Ticket revenue, week of ${esc(monday(view.end))}</h1>`,
      lead && para(`<strong>${esc(lead.title)}</strong> ${esc(lead.text)}`, 'font-size:16px;'),
      tiles(['kpi-commission', 'kpi-orders', 'kpi-new-customers', 'kpi-per-1000'].map(g).filter(Boolean)),
      waiting && para(esc(`${waiting[1]} of commission from ${waiting[0]} is still pending. TodayTix can still change it.`)),
      h2('New and existing TodayTix customers'), para(esc(view.sections.find((s) => s.id === 'cust').sub || '')),
      draw(g('new-existing-week')),
      draw(g('new-existing'), { title: 'Last 28 days, against the 28 before' }),
      draw(g('commission-by-type'), { images }), draw(g('orders-by-type'), { images }),
      h2('From visitor to paid ticket'),
      draw(g('funnel-week')),
      h3('Last 28 days, against the 28 before', 'Website only. Orders from the iPhone app are not in it.'), draw(g('funnel-steps')),
      draw(g('funnel-source')),
      h2('What changed over 28 days'), list(said.filter((i) => i !== lead)),
      next.length ? h2('What I would do next') + list(next) : '',
      h2('Where the money came from'),
      draw(g('top-shows'), { max: 6, title: 'Top shows, 28 days' }), draw(g('by-market')), draw(g('by-page')),
      draw(g('sellers'), { only: ['note'], title: 'Rates and sellers', sub: 'Last 28 days.' }), draw(g('money-pending')),
      button('cust'),
      footer('Every figure is from your dashboard. Weeks run Monday to Sunday in New York. “Usual” is the average of the 8 weeks before, with the lowest and highest beside it.'),
    ];
  },
};

const APP = {
  key: 'app', from: 'BWSC App', hash: 'app',
  must: ['dau-wau-mau', 'app-daily', 'app-actions', 'app-quality'],
  charts: ['app-daily', 'app-downloads'],
  subject: (c, end) => { const r = c.get('dau-wau-mau').blocks[0].rows.find((x) => /app/i.test(x[0].v)); if (!r) throw new Error('the saved dashboard has no iPhone app counts'); if (c.get('app-daily').stale) throw new Error('the iPhone app numbers are not last week’s'); return `iPhone app, week of ${monday(end)}: ${r[2].v} people, ${r[1].v} a day`; },
  body(c, view, images) {
    const g = (id) => c.get(id); const dwm = g('dau-wau-mau').blocks[0];
    const app = dwm.rows.find((x) => /app/i.test(x[0].v));
    const v = (x) => (x && typeof x === 'object' ? x : { v: x }); const people = v(app[2]).v; const did = (l) => g('app-actions').blocks[0].rows.find((r) => r[0] === l); const back = did('Came back another day'); const tap = did('Tapped a ticket link');
    const dl = g('app-downloads') && g('app-downloads').blocks.some((b) => b.type === 'chart') ? g('app-downloads') : null; // no chart = Apple has not answered
    const box = (label, x, line) => ({ blocks: [{ label, value: v(x).v, pills: [], lines: [v(x).s || line] }] });
    return [
      `<h1 style="font-size:22px;line-height:1.25;margin:0 0 8px;">iPhone app, week of ${esc(monday(view.end))}</h1>`,
      para(`<strong>${esc(g('app-daily').sub)}</strong>${dl ? ` ${esc(dl.sub.split('. ')[0])}.` : ''}`, 'font-size:16px;'),
      back && tap && people !== '0' && para(esc(`Of the ${people} people, ${v(back[1]).v} came back on another day and ${v(tap[1]).v} tapped a ticket link.${Number(String(people).replace(/,/g, '')) < 50 ? ' Numbers this small swing a lot from week to week, so watch the direction, not the size.' : ''}`)),
      tiles([box('DAU, daily', app[1], 'people on an average day'), box('WAU, weekly', app[2], 'people last week'), box('MAU, monthly', app[3], 'people in 28 days')]),
      draw(g('app-daily'), { images, sub: 'First day means the first time that person used it.' }),
      draw(dl, { images }),
      draw(g('app-stayed')),
      h2('Active people: app, accounts and website'), draw(g('dau-wau-mau')),
      h2(g('app-actions').title), draw(g('app-actions'), { title: null }), h2('Quality'), draw(g('app-quality'), { title: null }),
      button('app'),
      footer(`${view.sections.find((s) => s.id === 'app').sub} ${view.sections.find((s) => s.id === 'active').sub}`),
    ];
  },
};

const EMAILS = { revenue: REVENUE, app: APP };

/** One email from a saved view: { subject, html, charts } (charts: [id, block] to draw first). */
function buildOwnerEmail(kind, view, { images = {} } = {}) {
  const spec = EMAILS[kind]; if (!spec) throw new Error(`unknown email ${kind}`);
  const c = cardsOf(view); const lost = spec.must.filter((id) => !c.has(id));
  if (lost.length) throw new Error(`the saved dashboard is missing ${lost.join(', ')}`);
  return { from: spec.from, key: spec.key, subject: spec.subject(c, view.end), html: wrap(spec.body(c, view, images)), charts: spec.charts.filter((id) => c.has(id)).map((id) => [id, c.get(id).blocks.find((b) => b.type === 'chart')]).filter(([, b]) => b) };
}

module.exports = { button, buildOwnerEmail, chartSource, cardsOf, EMAILS };
