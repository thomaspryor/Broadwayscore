'use strict';

// BRO-9751: a daily spend row describes yesterday, while its account balance
// was observed at readAt. Keep the observation date with cumulative usage.
function providerReading(entry, ledgerDay) {
  const readAt = typeof entry.readAt === 'string' && Number.isFinite(Date.parse(entry.readAt))
    ? new Date(entry.readAt).toISOString() : null;
  return {
    readAt,
    day: readAt ? readAt.slice(0, 10) : ledgerDay,
    label: readAt ? `as of ${readAt}` : `(ledger day ${ledgerDay}; reading time unavailable)`,
  };
}

module.exports = { providerReading };
