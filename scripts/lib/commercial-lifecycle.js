'use strict';

// Queue selection and completion must stay usable without research credentials,
// network clients or a write-capable usage ledger (BRO-9016).
const { isCommercialScope } = require('./commercial-scope');
const isCalendarDate = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;

const isLifecycleTrigger = (trigger) => /^(closing-announcement|day-90):\d{4}-\d{2}-\d{2}$/.test(trigger || '');

// First observation of an announced end date, plus a two-week day-90 window.
// Completion lives in the durable queue, independent of pending-row release.
function lifecycleCandidates(shows, commercial, queue, today) {
  const out = [];
  for (const show of shows) {
    if (!isCommercialScope(show) || !['open', 'previews'].includes(show.status)) continue;
    const slug = show.slug || show.id;
    const entry = commercial.shows?.[slug] || commercial.shows?.[show.id];
    if (entry?.nonprofitOrg || entry?.recouped === true) continue;
    const triggers = [];
    if (isCalendarDate(show.closingDate) && show.closingDate >= today) {
      triggers.push(`closing-announcement:${show.closingDate}`);
    }
    const age = (Date.parse(today) - Date.parse(show.openingDate)) / 864e5;
    if (age >= 90 && age <= 104) triggers.push(`day-90:${show.openingDate}`);
    for (const trigger of triggers) {
      if (!queue.lifecycleCompleted?.[slug]?.[trigger]) {
        out.push({ slug, trigger });
        break; // closing takes priority; the next pass can queue day 90
      }
    }
  }
  return out;
}

function completeLifecycle(queue, slug, trigger, at) {
  if (!isLifecycleTrigger(trigger)) return queue;
  const triggers = { ...queue.triggers };
  delete triggers[slug];
  return { ...queue, updatedAt: at, shows: (queue.shows || []).filter(s => s !== slug), triggers,
    lifecycleCompleted: { ...queue.lifecycleCompleted,
      [slug]: { ...queue.lifecycleCompleted?.[slug], [trigger]: at } } };
}

module.exports = { isCalendarDate, isLifecycleTrigger, lifecycleCandidates, completeLifecycle };
