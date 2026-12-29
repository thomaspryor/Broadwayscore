'use strict';

// Private research history only. An analyst's estimate on a publication
// date is neither a distribution nor a final result. Never feed these rows
// back into the financial model or copy them to the public data checkout.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { latestRecoupEstimates, MAX_PCT } = require('./waltz-recoup-estimates');

const MAX_BYTES = 8 * 1024 * 1024;
const STALE_MS = 16 * 86400000;
const validPost = s => typeof s === 'string' && /^[a-z0-9]{4,16}$/.test(s);
const validSlug = s => typeof s === 'string' && /^[a-z0-9][a-z0-9-]{0,180}$/.test(s);
const utc = s => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
const date = d => typeof d === 'string' && utc(d + 'T00:00:00.000Z');
const validRange = p => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) &&
  p[0] >= 0 && p[0] <= p[1] && p[1] <= MAX_PCT;
const sameRange = (a, b) => a[0] === b[0] && a[1] === b[1];
const idFromUrl = url => typeof url === 'string' &&
  /^https:\/\/www\.reddit\.com\/r\/broadway\/comments\/([a-z0-9]{4,16})(?:\/|$)/i.exec(url)?.[1];
const fields = (value, names) => value && Object.keys(value).length === names.split(' ').length &&
  names.split(' ').every(key => Object.hasOwn(value, key));

function check(value) {
  if (!value) throw new Error('Invalid private analyst history');
}

function validate(h) {
  check(fields(h, 'attemptedAt lastCompleteAt newestPostAt rows status version') && h.version === 1 &&
    ['ok', 'empty', 'unavailable', 'stale', 'no-relevant-posts'].includes(h.status) && utc(h.attemptedAt) &&
    (h.lastCompleteAt === null || (utc(h.lastCompleteAt) && h.lastCompleteAt <= h.attemptedAt)) &&
    (h.newestPostAt === null || (utc(h.newestPostAt) && h.newestPostAt <= h.lastCompleteAt)) && Array.isArray(h.rows));
  const latest = new Map();
  for (const row of h.rows) {
    check(fields(row, 'pct postId publishedOn recordedAt slug via') && validSlug(row.slug) &&
      validPost(row.postId) && date(row.publishedOn) && utc(row.recordedAt) &&
      row.publishedOn <= row.recordedAt.slice(0, 10) && row.recordedAt <= h.lastCompleteAt &&
      validRange(row.pct) && ['archive', 'carried'].includes(row.via));
    const key = row.slug + '/' + row.postId;
    const prior = latest.get(key);
    if (prior) check(row.via === 'archive' && row.recordedAt >= prior.recordedAt &&
      (row.publishedOn === prior.publishedOn ? !sameRange(row.pct, prior.pct) : prior.via === 'carried'));
    latest.set(key, row);
  }
  return latest;
}

function archiveStatus(source, posts, now) {
  if (source === 'unavailable' || source === 'empty') return source;
  // 'reader': the same posts read another way (scripts/lib/analyst-posts.js).
  // Their rows keep via 'archive', which means read from the post itself.
  check(source === 'archive' || source === 'reader');
  if (!posts.length) return 'no-relevant-posts';
  return posts.every(p => Date.parse(now) - p.created_utc * 1000 > STALE_MS) ? 'stale' : 'ok';
}

// Caller has already checked the source, pagination and post type. Keep
// distinct post IDs even on the same day. An archive date can correct an
// imported seed. After that, only a changed range is a revision.
function nextHistory(prior, { source, posts, records, match, now }) {
  const status = archiveStatus(source, posts, now);
  const latest = prior === null ? new Map() : validate(prior);
  check(utc(now) && (!prior || prior.attemptedAt <= now));
  const h = { version: 1, status, attemptedAt: now, lastCompleteAt: prior?.lastCompleteAt ?? null,
    newestPostAt: prior?.newestPostAt ?? null, rows: [...(prior?.rows || [])] };
  if (status === 'unavailable') return h;
  h.lastCompleteAt = now;
  if (!posts.length) return h;
  function append(slug, postId, publishedOn, pct, via) {
    const valid = validPost(postId) && validSlug(slug) && validRange(pct) &&
      date(publishedOn) && publishedOn <= now.slice(0, 10);
    // Legacy seeds are optional. A new matched observation must have
    // complete provenance before advancing the private success clock.
    if (via === 'archive') check(valid);
    if (!valid) return;
    const key = slug + '/' + postId;
    const prev = latest.get(key);
    if (prev && (via === 'carried' || (sameRange(prev.pct, pct) && prev.publishedOn === publishedOn))) return;
    const row = { slug, postId, publishedOn, recordedAt: now, pct: [...pct], via };
    latest.set(key, row);
    h.rows.push(row);
  }
  // Seed only what was already on the record, before the live importer
  // applies its newest estimate. Never replay that seed over a correction.
  for (const [slug, rec] of Object.entries(records)) {
    if (rec?.analystRecoupPct) append(slug, idFromUrl(rec.analystRecoupUrl), rec.analystRecoupAsOf, rec.analystRecoupPct, 'carried');
  }
  const ordered = [...posts].sort((a, b) => a.created_utc - b.created_utc || a.id.localeCompare(b.id));
  for (const post of ordered) {
    const at = new Date(post.created_utc * 1000).toISOString();
    if (!h.newestPostAt || h.newestPostAt < at) h.newestPostAt = at;
    for (const [slug, figure] of latestRecoupEstimates([post], match)) {
      if (!Object.hasOwn(records, slug)) continue;
      check(post.id === idFromUrl(figure.url));
      append(slug, post.id, figure.asOf, figure.pct, 'archive');
    }
  }
  validate(h);
  return h;
}

const info = file => fs.lstatSync(file, { throwIfNoEntry: false });
const same = (a, b) => a?.dev === b?.dev && a?.ino === b?.ino;

function withReservation(file, use) {
  const fd = fs.openSync(file, 'wx', 0o600);
  let owned;
  try {
    owned = fs.fstatSync(fd);
    return use(fd, owned);
  } finally {
    try {
      if (owned && same(info(file), owned)) fs.unlinkSync(file);
    } finally {
      fs.closeSync(fd);
    }
  }
}

function checkPrivate(root) {
  const git = path.join(root, '.git');
  check(fs.realpathSync(root) === root && info(root)?.isDirectory() && info(git)?.isDirectory());
  // Check Git's configuration without printing the credential-bearing URL.
  const origin = execFileSync('git', ['--git-dir=' + git, 'config', '--local', '--get', 'remote.origin.url'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4000, env: { PATH: process.env.PATH } }).trim();
  const url = new URL(origin);
  check(url.protocol === 'https:' && url.host === 'github.com' &&
    url.pathname === '/thomaspryor/broadway-scorecard-data.git' && !url.search && !url.hash);
}

// The single-owner workflow pushes every file under its private clone.
// Stage in .git so interruption can never add a half-written file. The
// exclusive reservation also stops a second writer from losing an update.
function saveHistory(root, input) {
  checkPrivate(root);
  const git = path.join(root, '.git');
  const analytics = path.join(root, 'analytics');
  const dest = path.join(analytics, 'weekly-analyst.json');
  const lock = path.join(git, 'weekly-analyst.lock');
  if (!info(analytics)) fs.mkdirSync(analytics, { mode: 0o700 });
  const parent = info(analytics);
  const stage = info(git);
  check(parent.isDirectory() && parent.dev === stage.dev && fs.realpathSync(analytics) === analytics);
  withReservation(lock, (_fd, holder) => {
    const prev = info(dest);
    check(!prev || (prev.isFile() && prev.nlink === 1 && prev.size <= MAX_BYTES));
    const prior = prev ? JSON.parse(fs.readFileSync(dest, 'utf8')) : null;
    if (prev) check(prior !== null);
    const result = nextHistory(prior, input);
    const data = JSON.stringify(result) + '\n';
    check(Buffer.byteLength(data) <= MAX_BYTES);
    const temp = path.join(git, 'weekly-analyst.next');
    withReservation(temp, (fd, owned) => {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
      checkPrivate(root);
      check(same(info(analytics), parent) && same(info(git), stage) && same(info(lock), holder) &&
        same(info(temp), owned) && same(info(dest), prev) && (fs.fstatSync(fd).mode & 0o777) === 0o600);
      fs.renameSync(temp, dest);
      const dir = fs.openSync(analytics, 'r');
      try {
        check(same(fs.fstatSync(dir), parent));
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
      const written = info(dest);
      check(same(written, owned) && written.size === Buffer.byteLength(data) && (written.mode & 0o777) === 0o600);
    });
  });
}

module.exports = { archiveStatus, nextHistory, saveHistory, checkPrivate };
