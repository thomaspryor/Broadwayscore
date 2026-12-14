/**
 * BRO-9315: email settings decisions (src/lib/email-prefs.js) and the signed
 * settings link (src/lib/email-prefs-token.js). Pure: no network.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..');
const prefs = require(path.join(repo, 'src/lib/email-prefs.js'));
const tok = require(path.join(repo, 'src/lib/email-prefs-token.js'));
const { EMAIL_TOPICS } = require(path.join(repo, 'src/lib/email-topics.js'));

const SEG = Object.fromEntries(prefs.LISTS.map((l) => [l.key, l.segmentId]));
const contact = (extra = {}) => ({ id: 'c1', email: 'a@b.co', unsubscribed: false, properties: {}, ...extra });
const optOut = (...keys) => keys.map((k) => ({ id: EMAIL_TOPICS[k].id, subscription: 'opt_out' }));
const state = (o = {}) => prefs.buildState({ contact: contact(o.contact), topics: o.topics || [], segmentIds: o.segs || [SEG.broadway] });

test('state: Broadway reader sees Broadway + show updates, can add West End and Profitability', () => {
  const s = state();
  const keys = s.lists.map((l) => `${l.key}:${l.member ? 'member' : 'joinable'}`);
  assert.deepEqual(keys, ['broadway:member', 'west-end:joinable', 'money:joinable', 'shows:member']);
  assert.deepEqual(s.lists[0].topics, [{ key: 'bw_weekly', on: true }, { key: 'bw_opening', on: true }]);
  assert.equal(prefs.buildState({ contact: null }).exists, false);
});

test('state: an opted-out topic reads off; fantasy shows only for players', () => {
  const s = state({ topics: optOut('bw_opening'), segs: [SEG.broadway, SEG.fantasy] });
  assert.equal(s.lists.find((l) => l.key === 'broadway').topics[1].on, false);
  assert.ok(s.lists.find((l) => l.key === 'fantasy').member);
});

test('set_topic: one switch changes one email type only', () => {
  assert.deepEqual(prefs.planChange(state(), { type: 'set_topic', topic: 'bw_opening', on: false }), { topics: { bw_opening: false } });
  assert.equal(prefs.planChange(state(), { type: 'set_topic', topic: 'we_weekly', on: false }).error, 'bad-topic');
});

test('sunday_only: weekly on, everything else the reader gets off', () => {
  const p = prefs.planChange(state({ segs: [SEG.broadway, SEG.money] }), { type: 'sunday_only' });
  assert.deepEqual(p.topics, { bw_weekly: true, bw_opening: false, money: false, show_updates: false });
  assert.equal(p.money, 'stamp');
});

test('unsubscribed reader turning one thing on gets ONLY that thing back', () => {
  const s = state({ contact: { unsubscribed: true } });
  const p = prefs.planChange(s, { type: 'set_topic', topic: 'bw_weekly', on: true });
  assert.equal(p.unsubscribed, false);
  assert.deepEqual(p.topics, { bw_weekly: true, bw_opening: false, show_updates: false });
  assert.deepEqual(prefs.planChange(s, { type: 'keep_roundup' }).topics, { bw_weekly: true, bw_opening: false, show_updates: false });
});

test('pause: everything off, remembers what was on, resumes to exactly that', () => {
  const now = Date.parse('2026-12-14T15:00:00Z');
  const s = state({ topics: optOut('bw_opening') });
  const p = prefs.planChange(s, { type: 'pause' }, now);
  assert.deepEqual(p.topics, { bw_weekly: false, bw_opening: false, show_updates: false });
  assert.equal(p.properties.paused_until, '2027-01-13');
  assert.equal(p.properties.paused_topics, 'bw_weekly,show_updates');
  assert.equal(p.pausedSegment, 'add');
  const paused = state({ contact: { properties: { paused_until: '2027-01-13' } }, topics: optOut('bw_weekly', 'bw_opening', 'show_updates') });
  const r = prefs.planResume(paused, 'bw_weekly,show_updates');
  assert.deepEqual(r.topics, { bw_weekly: true, bw_opening: false, show_updates: true });
  assert.equal(r.pausedSegment, 'remove');
  assert.ok(prefs.pauseIsDue('2027-01-13', Date.parse('2027-01-13T12:00:00Z')));
  assert.ok(!prefs.pauseIsDue('2027-01-13', now));
});

test('any choice while paused ends the pause', () => {
  const paused = state({ contact: { properties: { paused_until: '2027-01-13' } } });
  const p = prefs.planChange(paused, { type: 'set_topic', topic: 'bw_weekly', on: true });
  assert.equal(p.pausedSegment, 'remove');
  assert.deepEqual(p.properties, { paused_until: null, paused_topics: null });
});

test('unsubscribe_all and join', () => {
  assert.equal(prefs.planChange(state(), { type: 'unsubscribe_all' }).unsubscribed, true);
  const j = prefs.planChange(state(), { type: 'join', list: 'west-end' });
  assert.equal(j.joinSegment, SEG['west-end']);
  assert.deepEqual(j.topics, { we_weekly: true, we_opening: true });
  assert.equal(prefs.planChange(state(), { type: 'join', list: 'broadway' }).error, 'bad-list');
});

test('token: round-trips, rejects other emails, tampering and a missing key', () => {
  const key = tok.signingKey({ SUPABASE_SERVICE_ROLE_KEY: 'x'.repeat(40) });
  const t = tok.tokenFor(' Reader@Example.com ', key);
  assert.match(t, /^1[0-9a-f]{32}$/);
  assert.deepEqual(tok.verifyToken('reader@example.com', t, key), { ok: true, email: 'reader@example.com' });
  assert.equal(tok.verifyToken('other@example.com', t, key).reason, 'bad-signature');
  assert.equal(tok.verifyToken('reader@example.com', `${t.slice(0, -1)}0`, key).ok, t.endsWith('0'));
  assert.equal(tok.verifyToken('reader@example.com', 'none', key).reason, 'malformed');
  assert.equal(tok.verifyToken('reader@example.com', '{{{contact.prefs_token}}}', key).reason, 'malformed');
  assert.equal(tok.verifyToken('reader@example.com', t, null).reason, 'no-key');
  assert.equal(tok.signingKey({}), null);
  assert.notEqual(tok.signingKey({ SUPABASE_SERVICE_ROLE_KEY: 'y'.repeat(40) }), key);
  assert.ok(tok.settingsUrl('Reader@Example.com', key).endsWith(`?e=reader%40example.com&t=${t}`));
  assert.ok(tok.BROADCAST_SETTINGS_URL.includes('{{{contact.prefs_token}}}'));
});

test('maskEmail', () => {
  assert.equal(prefs.maskEmail('Jane.Doe@Gmail.com'), 'ja•••@gmail.com');
});
