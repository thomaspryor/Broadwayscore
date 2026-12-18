#!/usr/bin/env node
'use strict';
/**
 * BRO-9566: the Codex runner's read-only look-up server. Started by scripts/codex/daily-runner.js
 * next to each `codex exec`, from the runner's own checkout and with only the read keys in its env
 * (scripts/lib/codex-lookup.js serverEnv). Codex talks to it with scripts/codex/lookup.js.
 *
 *   node scripts/codex/lookup-server.js --dir <queue dir> --transcript <file.jsonl> [--ttl-min 130]
 *
 * Exits when the runner (its parent) dies, the TTL passes or the queue directory is swapped.
 * Kill switch: CODEX_LOOKUP_DISABLED=1 (the runner then never starts it).
 */
const path = require('path');
const Q = require(path.join(__dirname, '../lib/codex-lookup-queue.js'));
const H = require(path.join(__dirname, '../lib/codex-lookup-handlers.js'));
const { redactSecrets } = require(path.join(__dirname, '../lib/codex-runner.js'));

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 && process.argv[i + 1] !== undefined ? process.argv[i + 1] : fallback;
}

async function main() {
  const dir = arg('dir');
  const transcript = arg('transcript');
  if (!dir || !transcript) { console.error('usage: lookup-server.js --dir <dir> --transcript <file>'); process.exit(2); }
  const ttlMs = Number(arg('ttl-min', '130')) * 60_000;
  let stop = false;
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stop = true; });
  const why = await Q.serve({
    dir, transcript, ttlMs, env: process.env, redactSecrets,
    handlers: { linear: H.linear, posthog: H.posthog, sentry: H.sentry, github: H.github },
    shouldStop: () => stop,
  });
  process.exit(why === 'stopped' || why === 'parent-gone' ? 0 : 1);
}

main().catch((e) => { console.error(`lookup-server: ${e.message}`); process.exit(1); });
