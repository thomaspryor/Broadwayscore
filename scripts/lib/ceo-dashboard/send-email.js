'use strict';
/** Draws the charts and sends one dashboard email to the owner (BRO-9749). Transactional only. */
const { renderChartPng } = require('../quickchart');
const { sendOwnerEmail, findEarlierSend, acceptedReceipt } = require('../owner-email-send');
const { buildOwnerEmail, chartSource } = require('./email');
const { renderRevenueChart } = require('./revenue-chart');
const { windowFor } = require('./dates');

async function sendDashboardEmail(kind, view, { to, dryRun = false, now = Date.now(), render, findEarlier = findEarlierSend, send = sendOwnerEmail } = {}) {
  const want = windowFor(new Date(now)).end;
  if (view.end !== want) throw new Error(`the saved page covers the week to ${view.end}, not ${want}`);
  const draft = buildOwnerEmail(kind, view);
  const subject = `${to ? '[Preview] ' : ''}${draft.subject}`;
  const owner = to || process.env.OWNER_EMAIL;
  if (!dryRun && !owner) throw new Error('OWNER_EMAIL not set');
  if (!dryRun && !to) {
    // The provider deduplicates for 24 hours. The sent list covers the rest
    // of the week. Do this before rendering any charts on a backup run.
    const earlier = await findEarlier({ subjectNeedle: draft.subject.split(':')[0], to: owner, sinceMs: Date.parse(`${view.end}T00:00:00Z`), startsWith: true });
    if (acceptedReceipt(earlier)) return { sent: false, alreadySent: true, reason: 'already sent', subject, html: draft.html };
  }
  // Keep the body and attachment order stable when rendering finishes out of order.
  const files = await Promise.all(draft.charts.map(async ([id, b]) => {
    let png;
    if (kind === 'revenue' && !render) {
      png = renderRevenueChart(b);
      if (!png) console.error('[dashboard-email] Local chart unavailable. The report will omit it.');
    } else {
      const draw = () => (render || renderChartPng)(chartSource(b), { width: 360, height: 220 });
      png = await draw() || await draw();
    }
    return png ? { filename: `${id}.png`, content: png.toString('base64'), content_id: id } : null;
  }));
  const attachments = files.filter(Boolean);
  const images = Object.fromEntries(attachments.map(({ content_id: id }) => [id, `cid:${id}`]));
  const mail = buildOwnerEmail(kind, view, { images });
  if (dryRun) return { sent: false, reason: 'dry-run', subject, html: mail.html, attachments };
  const retryOpts = process.env.CI || process.env.GITHUB_ACTIONS
    ? { log: () => console.error('[dashboard-email] Retrying after a temporary send failure.') }
    : undefined;
  const receipt = await send({ fromName: mail.from, subject, html: mail.html, attachments, to: owner, keyPrefix: `dashboard-${mail.key}`, weekKey: view.end, payloadHash: to ? String(now) : '', retryOpts });
  if (!acceptedReceipt(receipt)) throw new Error('Dashboard email acceptance unconfirmed');
  return { sent: true, id: receipt.id, subject, html: mail.html };
}

module.exports = { sendDashboardEmail };
