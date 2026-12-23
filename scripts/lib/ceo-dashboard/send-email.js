'use strict';
/** Draws the charts and sends one dashboard email to the owner (BRO-9749). Transactional only. */
const { renderChartPng } = require('../quickchart');
const { sendOwnerEmail, findEarlierSend } = require('../owner-email-send');
const { buildOwnerEmail, chartSource } = require('./email');
const { windowFor } = require('./dates');

async function sendDashboardEmail(kind, view, { to, dryRun = false, now = Date.now(), onAttempt, render = renderChartPng, findEarlier = findEarlierSend, send = sendOwnerEmail } = {}) {
  const want = windowFor(new Date(now)).end;
  if (view.end !== want) throw new Error(`the saved page covers the week to ${view.end}, not ${want}`);
  const attachments = []; const images = {};
  await Promise.all(buildOwnerEmail(kind, view).charts.map(async ([id, b]) => {
    const draw = () => render(chartSource(b), { width: 360, height: 220 });
    const png = await draw() || await draw(); // one more try; the numbers go out either way
    if (png) { images[id] = `cid:${id}`; attachments.push({ filename: `${id}.png`, content: png.toString('base64'), content_id: id }); }
  }));
  const mail = buildOwnerEmail(kind, view, { images }); const subject = `${to ? '[Preview] ' : ''}${mail.subject}`;
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html: mail.html, attachments };
  const owner = to || process.env.OWNER_EMAIL;
  if (!owner) throw new Error('OWNER_EMAIL not set');
  if (!to) {
    // Resend's own sent list is the record: its Idempotency-Key only lasts 24 hours.
    const earlier = await findEarlier({ subjectNeedle: mail.subject.split(':')[0], to: owner, sinceMs: Date.parse(`${view.end}T00:00:00Z`), startsWith: true });
    if (earlier) return { sent: false, alreadySent: true, reason: `already sent (${earlier.id})`, subject, html: mail.html };
  }
  if (onAttempt) onAttempt();
  const { id } = await send({ fromName: mail.from, subject, html: mail.html, attachments, to: owner, keyPrefix: `dashboard-${mail.key}`, weekKey: view.end, payloadHash: to ? String(now) : '' });
  return { sent: true, id, subject, html: mail.html };
}

module.exports = { sendDashboardEmail };
