'use strict';
// BRO-8864: a recorded-night replay run on a checkout without node_modules does not crash. The lane's source adapters
// catch the "Cannot find module 'cheerio'" load error and report it as a source error, so Playbill, Google News and the
// section pages all read as empty and the test fails with four unrelated-looking messages ("cititour never live",
// "0 aggregator sources", ...). That was the 2026-12-07 02:10Z "regression": a cloud session without `npm ci`, not a
// data change (the same replay passes on a halved shows.json and a different critic registry). The replay tests call
// assertReplayEnvironment() on every run so that case fails with its own message, first.

/** Adapter errors that mean the environment is broken, not the lane: a dependency that did not load. */
function moduleLoadProblems(errors) {
  return (errors || [])
    .filter((e) => e && /Cannot find module|Cannot find package|MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND/.test(String(e.error || e.message || e)))
    .map((e) => `${e.adapter || 'unknown'}: ${String(e.error || e.message || e).split('\n')[0]}`);
}

/** Returns the replay result when every adapter loaded; throws a message that names the fix when one did not. */
function assertReplayEnvironment(run) {
  if (!run || !Array.isArray(run.errors)) throw new Error('replay result has no errors list, so the environment guard cannot see adapter load failures (BRO-8864)');
  const problems = [...new Set(moduleLoadProblems(run && run.errors))];
  if (problems.length) {
    throw new Error(`replay environment is broken, not the lane: ${problems.join('; ')}. Run \`npm ci\` in this checkout and rerun (BRO-8864).`);
  }
  return run;
}

module.exports = { moduleLoadProblems, assertReplayEnvironment };
