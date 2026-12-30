// Kept apart from whats-playing.js so a page that only needs this sum does not
// load the whole schedule module (BRO-10298: it went onto every page of the site).

const pad = (n) => String(n).padStart(2, '0');

/** "YYYY-MM-DD" plus n days (n may be negative), by UTC arithmetic: no DST, no local zone. */
function addDays(day, n) {
  const [y, m, d] = day.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

module.exports = { addDays };
