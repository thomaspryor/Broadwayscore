'use strict';
/**
 * BRO-9809: the numbers every page's frame shows (footer review total, market-menu
 * counts, the shows whose venue changes their menu market) are worked out once at
 * prebuild, so a cold server does not score ~6,500 shows to draw a header and footer.
 *
 *   prebuild.sh           -> scripts/lib/site-shell/run.js -> build.ts writes SNAPSHOT_FILE
 *   next.config.js        -> inlineSnapshot() checks it and compiles the values into the build
 *   src/lib/site-shell.ts -> uses the inlined values, or computes them live when there are none
 *
 * Staleness: the snapshot names every file the generator opened (code and data) and
 * every env var that code reads, with one content hash over all of them. It is checked
 * once, by the build that compiles it in. Any difference means "compute live", never a
 * stale number. `_meta.lastUpdated` stamps and counts are not used: reviews.json can be
 * rebuilt with both unchanged.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const SNAPSHOT_FILE = 'data/site-shell-snapshot.json';
const VERSION = 1;
/** Linux refuses a single env string over 128 KB, and next.config `env` can reach process.env. */
const MAX_INLINE_BYTES = 64 * 1024;
/** Set by the build itself, or different between prebuild and next build by design. */
const IGNORED_ENV = new Set(['NODE_ENV', 'NEXT_PUBLIC_BUILD_DATE', 'NEXT_RUNTIME', 'NEXT_PHASE', 'NEXT_DEPLOYMENT_ID', 'SITE_SHELL_SNAPSHOT']);

/** Names of the env vars a source text reads. */
function envNames(text) {
  const names = new Set();
  for (const m of text.matchAll(/\benv(?:\.|\[['"])([A-Z][A-Z0-9_]*)/g)) if (!IGNORED_ENV.has(m[1])) names.add(m[1]);
  return [...names];
}

/** One hash over the inputs' contents and the env vars' values. An absent file is an input too;
 *  a name ending in '/' is a directory whose listing was read. */
function hashInputs({ files, env: names }, { root = REPO_ROOT, env = process.env } = {}) {
  const h = crypto.createHash('sha256');
  for (const f of [...files].sort()) {
    let content;
    try { content = f.endsWith('/') ? fs.readdirSync(path.join(root, f)).sort().join('\n') : fs.readFileSync(path.join(root, f)); } catch { content = null; }
    h.update(`${f}\0${content !== null ? crypto.createHash('sha256').update(content).digest('hex') : 'absent'}\n`);
  }
  // Values go in hashed only: an env var can hold a secret.
  for (const n of [...names].sort()) h.update(`env ${n}\0${env[n] === undefined ? 'unset' : `=${env[n]}`}\n`);
  return h.digest('hex');
}

function writeSnapshot({ inputs, values }, { root = REPO_ROOT, env = process.env } = {}) {
  const out = path.join(root, SNAPSHOT_FILE);
  const snapshot = { version: VERSION, inputsHash: hashInputs(inputs, { root, env }), inputs, values };
  fs.writeFileSync(`${out}.${process.pid}.tmp`, JSON.stringify(snapshot));
  fs.renameSync(`${out}.${process.pid}.tmp`, out);
  return snapshot;
}

/**
 * The snapshot's values as a JSON string when it describes exactly this checkout and
 * environment, else null with the reason. Never throws.
 * @returns {{ json: string|null, reason: string }}
 */
function readFreshSnapshot({ root = REPO_ROOT, env = process.env } = {}) {
  let snap;
  try { snap = JSON.parse(fs.readFileSync(path.join(root, SNAPSHOT_FILE), 'utf8')); } catch { return { json: null, reason: 'no snapshot' }; }
  if (snap?.version !== VERSION || !snap.values || !snap.inputs?.files?.length || !Array.isArray(snap.inputs.env)) return { json: null, reason: 'unreadable snapshot' };
  if (hashInputs(snap.inputs, { root, env }) !== snap.inputsHash) return { json: null, reason: 'data, code or environment changed since prebuild' };
  const json = JSON.stringify(snap.values);
  if (Buffer.byteLength(json) > MAX_INLINE_BYTES) return { json: null, reason: `values over ${MAX_INLINE_BYTES} bytes` };
  return { json, reason: 'fresh' };
}

/** For next.config.js `env`: the values to compile in, or '' for "compute live". */
function inlineSnapshot({ production, ...opts } = {}) {
  if (!production) return ''; // next dev keeps picking up data edits
  const { json, reason } = readFreshSnapshot(opts);
  if (!json) console.warn(`${process.env.GITHUB_ACTIONS === 'true' ? '::warning::' : ''}[site-shell] not using ${SNAPSHOT_FILE} (${reason}): cold servers will score every show to render the page frame.`);
  return json || '';
}

module.exports = { IGNORED_ENV, MAX_INLINE_BYTES, SNAPSHOT_FILE, VERSION, envNames, hashInputs, inlineSnapshot, readFreshSnapshot, writeSnapshot };
