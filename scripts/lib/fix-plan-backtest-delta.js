'use strict';

// Compare the same backtest on the original inputs and the plan's in-memory result.
function closingWatchDelta(actions, before, after, runBacktest) {
  if (!actions.some((a) => a.type === 'data-edit' && a.file === 'commercial.json')) return null;
  const first = runBacktest(before);
  const last = runBacktest(after);
  const format = (r) => `${r.inWindow}/${r.forecasts} (${(r.share * 100).toFixed(2)}%)`;
  const changed = first.inWindow !== last.inWindow || first.forecasts !== last.forecasts;
  return `Closing Watch backtest (cutoff ${first.cutoff}): before ${format(first)}; after ${format(last)}${changed ? ' [changed: review the backtest floor]' : ' [unchanged]'}`;
}

module.exports = { closingWatchDelta };
