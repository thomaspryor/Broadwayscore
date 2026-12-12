'use strict';
/**
 * Pure check behind scripts/check-show-ticket-links.js (BRO-8682, BRO-8684):
 * does each named show have (or, with absent, lack) a ticket link on one platform?
 * An unknown id never passes, even as "absent".
 */
function checkTicketLinks(shows, ids, platform, absent) {
  const want = String(platform).toLowerCase();
  return ids.map(id => {
    const show = shows.find(s => s.id === id);
    if (!show) return { id, ok: false, unknown: true, detail: 'unknown show id' };
    const link = (show.ticketLinks || []).find(l => String(l.platform || '').toLowerCase() === want);
    const ok = absent ? !link : !!(link && link.url);
    return { id, ok, detail: link ? `has ${link.platform}: ${link.url}` : `no ${platform} link` };
  });
}

module.exports = { checkTicketLinks };
