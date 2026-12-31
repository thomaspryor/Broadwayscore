'use strict';

/**
 * Fail a script that ends before its work does (BRO-7758).
 *
 * When an awaited promise never settles and nothing else is pending, Node drains
 * the event loop and exits 0. Nothing is thrown or printed. On 2026-10-26 the
 * weekly critic-coverage audit stopped that way at critic 139 of 148: the job
 * was green, and the missing outlet heartbeat only showed up as a stale-data
 * card 5 days later (BRO-6698).
 *
 *   const guard = armUnfinishedExitGuard('my-script');
 *   (async () => { ...; guard.done(); })();
 *
 * An exit that already has a non-zero code keeps it. A deliberate early
 * process.exit(0) must call done() first.
 */
function armUnfinishedExitGuard(name, proc = process) {
  let finished = false;
  proc.on('exit', (code) => {
    if (finished || code) return;
    console.error(`::error::${name} stopped before finishing: something it was waiting for never answered, and Node exits 0 when that happens.`);
    proc.exitCode = 1;
  });
  return { done() { finished = true; } };
}

module.exports = { armUnfinishedExitGuard };
