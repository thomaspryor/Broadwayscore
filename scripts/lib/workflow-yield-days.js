'use strict';

const { MS_PER_DAY, toDayKey } = require('./arm-yield');

function workflowYieldDays(endDay, requestedDays) {
  const end = Date.parse(`${endDay}T00:00:00Z`);
  // A run may still be in progress when its start date is first recorded.
  // Revisit a full week plus today so late successes replace false zeroes.
  const count = Math.max(8, requestedDays);
  return Array.from({ length: count }, (_, i) =>
    toDayKey(end - (count - i - 1) * MS_PER_DAY));
}

module.exports = { workflowYieldDays };
