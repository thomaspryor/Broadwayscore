'use strict';

// An export contains primary keys, but no foreign keys. Keep the reviewed
// relationships here, so an unfamiliar table cannot be written in a guessed
// order. Fields not involved in matching stay in the archive, not this map.
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual } = require('node:util');

const AUTH = 'auth.users';
const CONFIG = 'money_welcome_kick_config';
const generatedLogs = new Set([
  'diary_refiles', 'follow_events', 'import_fetch_log', 'mezzanine_search_log', 'push_alert_log',
  'show_events', 'theatr_screenshot_log', 'unmatched_imports',
]);
const uuid = x => typeof x === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(x);
const text = x => typeof x === 'string' && x.length > 0 && !x.includes('\0');
const calendarDay = x => text(x) && /^\d{4}-\d\d-\d\d$/.test(x) && !isNaN(Date.parse(x))
  && new Date(x).toISOString().slice(0, 10) === x;
const timestamp = x => text(x) && calendarDay(x.slice(0, 10)) && /^\d{4}-\d\d-\d\dT/.test(x)
  && Number.isFinite(Date.parse(x));
const accountEmail = x => (x.email || '').trim().toLowerCase();
const accountPhone = x => (x.phone || '').trim().replace(/^\+/, '');

// Linked providers belong to the target identity service. Copying the source
// list does not link a Google/Apple identity. All other supplied metadata has
// to come back intact; the service can add its own fields.
function customAppMetadata(metadata) {
  if (metadata == null) return undefined;
  const { provider, providers, ...custom } = metadata;
  return custom;
}

function metadataMatches(expected, actual) {
  return Object.entries(expected ?? {}).every(([key, value]) =>
    record(actual) && Object.hasOwn(actual, key) && isDeepStrictEqual(actual[key], value));
}

// Restore access state only on an isolated target. Date rounding must not
// lift an active ban early. The admin API receives a duration, not an expiry.
function authPayload(u, now = Date.now()) {
  const remaining = Date.parse(u.banned_until) - now;
  return {
    id: u.id, email: u.email || undefined, phone: u.phone || undefined,
    email_confirm: !!(u.email && u.email_confirmed_at), phone_confirm: !!(u.phone && u.phone_confirmed_at),
    user_metadata: u.user_metadata, app_metadata: customAppMetadata(u.app_metadata),
    ...(remaining > 0 ? { ban_duration: Math.ceil(remaining / 1000) + 's' } : {}),
  };
}

function authMatches(u, result, now = Date.now()) {
  return result?.id === u.id && accountEmail(result) === accountEmail(u) && accountPhone(result) === accountPhone(u)
    && metadataMatches(u.user_metadata, result.user_metadata)
    && metadataMatches(customAppMetadata(u.app_metadata), result.app_metadata)
    && !!result.email_confirmed_at === !!(u.email && u.email_confirmed_at)
    && !!result.phone_confirmed_at === !!(u.phone && u.phone_confirmed_at)
    && (!(Date.parse(u.banned_until) > now) || Date.parse(result.banned_until) >= Date.parse(u.banned_until));
}

const id = { id: uuid };
const user = { user_id: uuid };
const slug = { critic_slug: text };
const pk = {
  [AUTH]: id, profiles: id, lists: id, list_items: id, reviews: id, user_review_photos: id,
  critic_claims: id, critic_requests: id, critic_profiles: slug, critic_reach: slug,
  critic_opening_notices: { ...slug, show_slug: text }, critic_page_views: { ...slug, day: calendarDay },
  diary_shares: user, plan_shares: user, fantasy_entries: id, fantasy_leagues: id,
  welcome_emails: user, welcome_series_emails: { ...user, step: text }, watchlist: id,
  money_scorecard_signups: { email: text }, [CONFIG]: { id: x => x === true },
  score_call_shows: { show_id: text }, score_calls: { ...user, show_id: text },
  seen_unrated: { ...user, show_id: text }, show_refresh_state: { key: text },
  user_follows: { ...user, key: text }, user_show_stubs: { id: text }, user_own_shows: { id: text }, push_tokens: id, push_log: id,
};
for (const name of generatedLogs) pk[name] = { id: Number.isSafeInteger };

const account = { user_id: AUTH };
const profile = { user_id: 'profiles' };
const parents = {
  profiles: { id: AUTH }, lists: profile, list_items: { list_id: 'lists' },
  reviews: profile, user_review_photos: { ...account, review_id: 'reviews' },
  watchlist: profile, diary_shares: profile, plan_shares: profile, seen_unrated: profile, user_own_shows: profile,
  score_calls: { ...account, show_id: 'score_call_shows' },
  critic_claims: account, critic_profiles: account, critic_requests: account,
  push_tokens: account, push_alert_log: account, user_follows: account,
  welcome_emails: account, welcome_series_emails: account,
};
const record = o => o != null && typeof o === 'object' && !Array.isArray(o);

// Only these messages can reach stdout/stderr. File paths, raw exceptions,
// supplied identifiers and provider replies can contain reader data.
class RestoreError extends Error {}
function ensure(condition, message) {
  if (!condition) throw new RestoreError(message);
}

function orderTables(names, edges = parents) {
  const remaining = new Set(names);
  const ordered = [];
  while (remaining.size) {
    const ready = [...remaining].sort().filter(t =>
      !Object.values(edges[t] || {}).some(parent => remaining.has(parent)));
    ensure(ready.length, 'circular dependency in selected tables');
    for (const table of ready) {
      remaining.delete(table);
      ordered.push(table);
    }
  }
  return ordered;
}

// A single validated in-memory copy is the source of writes. Never re-open a
// selected file after auth creation. NDJSON comes from supabase-backup.js.
function readFile(file, name, lines = false) {
  try {
    const stat = fs.lstatSync(file);
    ensure(stat.isFile() && stat.nlink === 1, name + ' is not a regular archive file');
    const data = new TextDecoder('utf-8', { fatal: true }).decode(fs.readFileSync(file));
    if (!lines) return JSON.parse(data);
    const rows = data.split('\n');
    if (rows.at(-1) === '') rows.pop();
    return rows.map((line, i) => {
      try { return JSON.parse(line); }
      catch { throw new RestoreError(name + ' invalid JSON at line ' + (i + 1)); }
    });
  } catch (err) {
    if (err instanceof RestoreError) throw err;
    throw new RestoreError(name + ' missing, unreadable or malformed');
  }
}

const keys = name => Object.keys(pk[name]);
function rowKey(name, row) {
  return JSON.stringify(keys(name).map(field => row[field]));
}

// Primary keys alone miss collisions across batches. Mirror this project's
// alternate keys and partial/expression indexes. PostgreSQL treats NULLs as
// distinct unless the index explicitly coalesces them.
const uniqueFields = {
  diary_shares: ['token'], fantasy_entries: ['email', 'season'], fantasy_leagues: ['code'],
  follow_events: ['key', 'show_id'], list_items: ['list_id', 'show_id'], lists: ['share_slug'],
  plan_shares: ['token'], push_log: ['show_id', 'notification_type'], push_tokens: ['token'],
  show_events: ['show_id', 'type', 'value'], user_review_photos: ['storage_path'],
  watchlist: ['user_id', 'show_id'],
};

function alternateKeys(name, row, at) {
  if (name === AUTH) {
    const email = accountEmail(row);
    const phone = accountPhone(row);
    ensure(!row.deleted_at && !row.is_anonymous, at + ' deleted or anonymous account needs separate reconciliation');
    ensure((row.app_metadata == null || record(row.app_metadata)) &&
      (row.user_metadata == null || record(row.user_metadata)), at + ' invalid account metadata');
    for (const field of ['email_confirmed_at', 'phone_confirmed_at', 'banned_until']) {
      ensure(row[field] == null || timestamp(row[field]), at + ' invalid account timestamp');
    }
    ensure(text(email) || text(phone), at + ' missing account sign-in identifier');
    return [['email', email || null], ['phone', phone || null]];
  }
  if (name === 'critic_claims') {
    ensure(text(row.critic_slug) && /^[a-z0-9][a-z0-9-]{0,99}$/.test(row.critic_slug) &&
      ['pending', 'approved', 'declined'].includes(row.status), at + ' invalid claim key or status');
    ensure(typeof row.contact_email === 'string' && [...row.contact_email].length <= 254, at + ' invalid claim contact');
    if (row.status === 'pending') return [['pending', row.user_id], ['pair', row.user_id, row.critic_slug]];
    if (row.status === 'approved') return [['approved', row.critic_slug]];
  }
  if (name === 'user_review_photos') {
    ensure(text(row.storage_path) && row.storage_path.split('/', 1)[0] === row.user_id,
      at + ' invalid photo storage owner');
  }
  if (name === 'diary_shares' || name === 'plan_shares') {
    const length = text(row.display_name) && [...row.display_name.replace(/^ +| +$/g, '')].length;
    ensure(text(row.token) && /^[a-f0-9]{32}$/.test(row.token) && length >= 1 && length <= 30,
      at + ' invalid share token or display name');
  }
  if (name === 'import_fetch_log') {
    ensure(uuid(row.user_id) && typeof row.slug === 'string', at + ' invalid import log');
  }
  if (name === 'user_follows') {
    ensure(/^(tag|theater|person|critic):[a-z0-9-]{1,120}$/.test(row.key), at + ' invalid follow key');
  }
  // The Dec 24 constraint is NOT VALID on old rows but enforced on every
  // insert, including a faithful restore of a previously accepted backup.
  if (name === 'fantasy_entries') {
    ensure(text(row.email) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email) && [...row.email].length <= 254 &&
      text(row.season) && [...row.season].length >= 4 && [...row.season].length <= 30 &&
      [row.team_name, row.league_name].every(x => x == null || (typeof x === 'string' && [...x].length <= 50)) &&
      Number.isInteger(row.total_cost) && row.total_cost >= 0 &&
      Array.isArray(row.picks) && row.picks.length >= 1 && row.picks.length <= 8 && row.picks.every(p => typeof p === 'string'),
    at + ' invalid fantasy entry');
  }
  if (name === 'unmatched_imports') {
    ensure(uuid(row.user_id) && row.source != null && row.title != null &&
      (row.date_seen == null || calendarDay(row.date_seen)), at + ' invalid import key');
    return [[row.user_id, row.source, row.title, row.venue ?? '', row.date_seen ?? '1900-01-01']];
  }
  const fields = uniqueFields[name];
  if (!fields) return [];
  const parts = fields.map(k => row[k]);
  // Of the ordinary unique fields only lists.share_slug is nullable.
  ensure(name === 'lists' || parts.every(value => value != null), at + ' missing required unique key');
  return [parts];
}

function indexRows(name, rows, count) {
  ensure(Number.isSafeInteger(count) && count >= 0 && rows.length === count,
    name + ' count differs from manifest');
  const index = new Map();
  const alternate = new Set();
  let fields;
  for (const [i, row] of rows.entries()) {
    const at = name + ' row ' + (i + 1);
    ensure(record(row) && keys(name).every(k => pk[name][k](row[k])), at + ' invalid primary key');
    if (name === AUTH) {
      ensure((row.email == null || typeof row.email === 'string') && (row.phone == null || typeof row.phone === 'string'),
        at + ' invalid sign-in identifier');
    } else {
      // PostgREST rejects a batch whose rows do not have the same keys.
      fields ??= Object.keys(row).sort();
      if (i === 0) ensure(fields.every(field => /^[a-z_][a-z0-9_]*$/.test(field)), at + ' invalid column name');
      ensure(isDeepStrictEqual(Object.keys(row).sort(), fields), at + ' inconsistent columns');
    }
    const key = rowKey(name, row);
    ensure(!index.has(key), at + ' duplicate primary key');
    for (const parts of alternateKeys(name, row, at)) {
      if (parts.some(x => x == null)) continue;
      const token = JSON.stringify(parts);
      ensure(!alternate.has(token), at + ' duplicate unique value');
      alternate.add(token);
    }
    index.set(key, row);
  }
  return index;
}

function checkParents(plan, { allowExternal = false } = {}) {
  for (const table of plan.tables) {
    for (const [i, row] of table.rows.entries()) {
      const at = table.name + ' row ' + (i + 1);
      for (const [column, parent] of Object.entries(parents[table.name] || {})) {
        const value = row[column];
        if (value === null && table.name === 'push_tokens' && column === 'user_id') continue;
        const fields = keys(parent);
        ensure(fields.length === 1, at + ' unsupported composite parent in ' + parent);
        const [field] = fields;
        ensure(pk[parent][field](value), at + ' invalid ' + column);
        const index = plan.indexes.get(parent);
        if (!index && allowExternal) {
          plan.external.add(parent);
          continue;
        }
        const target = index?.get(JSON.stringify([value]));
        ensure(target, at + ' missing parent in ' + parent);
        if (parent === 'reviews' && table.name === 'user_review_photos') {
          ensure(target.user_id === row.user_id, at + ' photo and review have different owners');
        }
      }
    }
  }
}

function prepareRestore({ dir, only, includeAuth, skipConfig }) {
  const root = path.resolve(dir);
  try {
    ensure(fs.lstatSync(root).isDirectory() && fs.lstatSync(path.join(root, 'tables')).isDirectory(),
      'archive and tables must be directories');
  } catch { throw new RestoreError('archive and tables must be directories'); }
  const m = readFile(path.join(root, 'BACKUP_MANIFEST.json'), 'manifest');
  ensure(record(m) && record(m.tables) && Object.keys(m.tables).length > 0 &&
    timestamp(m.created),
  'invalid archive manifest');
  const names = only || Object.keys(m.tables);
  ensure(names.length && new Set(names).size === names.length, 'missing or duplicate table selection');
  for (const name of names) {
    ensure(Object.hasOwn(pk, name) && name !== AUTH && Object.hasOwn(m.tables, name),
      'unknown table or unreviewed dependency, check the selected names and export schema');
    ensure(record(m.tables[name]) && isDeepStrictEqual(m.tables[name].pk, keys(name)), name + ' unexpected primary key');
  }
  ensure(!(skipConfig && only?.includes(CONFIG)), 'cannot select and skip integration configuration');
  const plan = { tables: [], indexes: new Map(), external: new Set(), users: null, skipped: false };
  if (includeAuth) {
    ensure(m.auth_users > 0, 'missing auth inventory');
    plan.users = readFile(path.join(root, 'auth_users.ndjson'), 'auth users', true);
    plan.indexes.set(AUTH, indexRows(AUTH, plan.users, m.auth_users));
  }
  for (const name of orderTables(names)) {
    if (name === CONFIG && skipConfig) {
      plan.skipped = true;
      continue;
    }
    const rows = readFile(path.join(root, 'tables', name + '.ndjson'), name, true);
    plan.indexes.set(name, indexRows(name, rows, m.tables[name].rows));
    plan.tables.push({ name, rows });
  }
  ensure(plan.tables.length, 'no tables selected');
  checkParents(plan, { allowExternal: true });
  return plan;
}

// Tables in a backup that prepareRestore would refuse. The daily verify step reports them,
// so a new table is noticed the day it appears and not during a recovery (BRO-9944).
function unplannedTables(tables) {
  return Object.entries(tables).filter(([name, t]) => name === AUTH || !Object.hasOwn(pk, name) ||
    !isDeepStrictEqual(t.pk, keys(name))).map(([name]) => name);
}

module.exports = { AUTH, unplannedTables, CONFIG, authPayload, authMatches, RestoreError, ensure, prepareRestore, orderTables, keys,
  rowKey, indexRows, checkParents, mayRegenerate: name => generatedLogs.has(name) };
