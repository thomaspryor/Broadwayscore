'use strict';
// The two jobs run on different hosts. Keep the latest email inputs next
// to the existing private traffic history, never in a public run artifact.
// A missing or stale handoff makes the email job regenerate the numbers.
const fs = require('node:fs');
const path = require('node:path');

const REPORT = 'traffic-sources-report.md';
const SUMMARY = 'traffic-sources-summary.md';
const FILES = [REPORT, SUMMARY, 'traffic-metrics.json', 'social-report.json'];
const RAW = 'traffic-sources-raw.json';
const LIMIT = 6 * 1024 * 1024;

function binding(env) {
  const { GITHUB_REPOSITORY: repo, GITHUB_SHA: sha, GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt } = env;
  if (!repo || !sha || !/^\d+$/.test(run) || !/^\d+$/.test(attempt)) throw new Error('Missing run identity');
  return [repo, sha, run, attempt].join('/');
}

function read(file, limit) {
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.size > limit) throw new Error('Unexpected input file');
  return fs.readFileSync(file, 'utf8');
}

function check(files) {
  if (!files || !/^# /m.test(files[REPORT]) || !/^## What changed/m.test(files[REPORT])
      || !/^# Your traffic/m.test(files[SUMMARY]) || !/^## What's working/m.test(files[SUMMARY])) {
    throw new Error('Incomplete report');
  }
  for (const [name, value] of Object.entries(files)) {
    if (!FILES.includes(name) || typeof value !== 'string') throw new Error('Unexpected report field');
    if (name.endsWith('.json')) JSON.parse(value);
  }
}

function selectBots(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.filter((row) => row && typeof row.os === 'string' && typeof row.browser === 'string'
    && Number.isFinite(Number(row.viewportWidth)) && ['string', 'number'].includes(typeof row.viewportWidth))
    .map(({ os, browser, viewportWidth }) => ({ os, browser, viewportWidth }));
}

function pack(directory, file, env) {
  const run = binding(env);
  const files = {};
  for (const name of FILES) {
    const src = path.join(directory, name);
    if (!fs.existsSync(src)) continue;
    const value = read(src, LIMIT);
    if (name === 'traffic-metrics.json') {
      const { metrics, tiles, charts } = JSON.parse(value);
      files[name] = JSON.stringify({ metrics, tiles, charts });
    } else files[name] = value;
  }
  check(files);
  // The weekly supplement needs only the same bot exclusions, never
  // the raw provider replies, full history or individual social accounts.
  let bots = [];
  const raw = path.join(directory, RAW);
  if (fs.existsSync(raw)) bots = selectBots(JSON.parse(read(raw, 64 * 1024 * 1024)).allBots);
  const body = JSON.stringify({ run, files, bots });
  if (Buffer.byteLength(body) > LIMIT) throw new Error('Report too large');
  const tmp = file + '.new';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body);
    fs.renameSync(tmp, file);
  } finally {
    fs.closeSync(fd);
    fs.rmSync(tmp, { force: true });
  }
}

function unpack(directory, file, env) {
  const { run, files, bots } = JSON.parse(read(file, LIMIT));
  if (run !== binding(env)) throw new Error('Different run');
  check(files);
  // Install the complete set atomically. The fallback must never pick
  // up part of an old report, including an old social or metrics file.
  const tmp = fs.mkdtempSync(directory + '.');
  try {
    for (const [name, value] of Object.entries(files)) {
      fs.writeFileSync(path.join(tmp, name), value, { flag: 'wx', mode: 0o600 });
    }
    fs.writeFileSync(path.join(tmp, RAW), JSON.stringify({ allBots: selectBots(bots) }), { mode: 0o600 });
    fs.renameSync(tmp, directory);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

if (require.main === module) {
  try {
    const core = '/tmp/core-data-checkout';
    const base = path.join(core, 'analytics');
    if (fs.realpathSync(base) !== base || !fs.lstatSync(path.join(core, '.git')).isDirectory()) {
      throw new Error('Missing private checkout');
    }
    const operation = process.argv[2] === 'pack' ? pack : process.argv[2] === 'unpack' ? unpack : null;
    if (!operation) throw new Error('Unknown operation');
    operation('traffic-analysis', path.join(base, 'traffic-mail.json'), process.env);
  } catch {
    console.error('Private traffic handoff unavailable.');
    process.exitCode = 1;
  }
}

module.exports = { pack, unpack };
