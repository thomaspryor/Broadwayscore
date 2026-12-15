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
  assert.deepEqual(keys, ['broadway:member', 'west-end:joinable', 'money:joinable', 'shows:member', 'account:member']);
  assert.deepEqual(s.lists[0].topics, [{ key: 'bw_weekly', on: true }, { key: 'bw_opening', on: true }]);
  assert.equal(prefs.buildState({ contact: null }).exists, false);
});

test('state: a reader who is not a contact still sees show updates and can switch them off (BRO-9347)', () => {
  const s = prefs.buildState({ contact: null });
  assert.equal(s.exists, false);
  const keys = s.lists.map((l) => `${l.key}:${l.member ? 'member' : 'joinable'}`);
  assert.deepEqual(keys, ['west-end:joinable', 'money:joinable', 'shows:member', 'account:member']);
  assert.deepEqual(s.lists.find((l) => l.key === 'shows').topics, [{ key: 'show_updates', on: true }]);
});

test('client creates a bare contact with no segment (BRO-9347)', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response('{"object":"contact","id":"c9"}', { status: 200 }); };
  const c = prefs.createPrefsClient({ apiKey: 'k', fetchImpl });
  await c.createContact(' Reader@Example.com ');
  assert.equal(calls[0].url, 'https://api.resend.com/contacts');
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: 'reader@example.com' });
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
  assert.deepEqual(p.topics, { bw_weekly: true, bw_opening: false, money: false, show_updates: false, getting_started: false });
  assert.equal(p.money, 'stamp');
});

test('unsubscribed reader turning one thing on gets ONLY that thing back', () => {
  const s = state({ contact: { unsubscribed: true } });
  const p = prefs.planChange(s, { type: 'set_topic', topic: 'bw_weekly', on: true });
  assert.equal(p.unsubscribed, false);
  assert.deepEqual(p.topics, { bw_weekly: true, bw_opening: false, show_updates: false, getting_started: false });
  assert.deepEqual(prefs.planChange(s, { type: 'keep_roundup' }).topics, { bw_weekly: true, bw_opening: false, show_updates: false, getting_started: false });
});

test('pause: everything off, remembers what was on, resumes to exactly that', () => {
  const now = Date.parse('2026-12-14T15:00:00Z');
  const s = state({ topics: optOut('bw_opening') });
  const p = prefs.planChange(s, { type: 'pause' }, now);
  assert.deepEqual(p.topics, { bw_weekly: false, bw_opening: false, show_updates: false, getting_started: false });
  assert.equal(p.properties.paused_until, '2027-01-13');
  assert.equal(p.properties.paused_topics, 'bw_weekly,show_updates,getting_started,off:bw_opening,~2');
  assert.equal(p.pausedSegment, 'add');
  const paused = state({ contact: { properties: { paused_until: '2027-01-13' } }, topics: optOut('bw_weekly', 'bw_opening', 'show_updates', 'getting_started') });
  const r = prefs.planResume(paused, 'bw_weekly,show_updates,getting_started,off:bw_opening,~2');
  assert.deepEqual(r.topics, { bw_weekly: true, bw_opening: false, show_updates: true, getting_started: true });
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

test('oneClickUrl signs the address and names a real topic the route accepts', () => {
  const key = 'k'.repeat(64);
  const t = tok.tokenFor('reader@example.com', key);
  const u = new URL(tok.oneClickUrl('Reader@Example.com', 'show_updates', key));
  assert.equal(u.pathname, '/api/email-prefs/one-click');
  assert.equal(u.searchParams.get('e'), 'reader@example.com');
  assert.equal(u.searchParams.get('t'), t);
  assert.equal(u.searchParams.get('topic'), 'show_updates');
  assert.ok(tok.verifyToken(u.searchParams.get('e'), u.searchParams.get('t'), key).ok);
  for (const k of Object.keys(EMAIL_TOPICS)) assert.match(new URL(tok.oneClickUrl('a@b.co', k, key)).searchParams.get('topic'), /^[a-z_]{3,20}$/);
  assert.throws(() => tok.oneClickUrl('a@b.co', 'weekly', key), /unknown topic/);
  assert.throws(() => tok.oneClickUrl('a@b.co', 'show_updates', null));
});

test('maskEmail', () => {
  assert.equal(prefs.maskEmail('Jane.Doe@Gmail.com'), 'ja•••@gmail.com');
});

// Found by the live end-to-end run (BRO-9315): Resend returns custom properties
// as {value, type} objects, and PATCH /contacts/{id}/topics takes a bare array.
const topicsLib = require(path.join(repo, 'src/lib/email-topics.js'));
const asResend = (props) => Object.fromEntries(Object.entries(props).map(([k, v]) => [k, { value: v, type: 'string' }]));

test('state reads Resend-shaped {value, type} properties', () => {
  const s = state({ contact: { properties: asResend({ paused_until: '2027-01-13', paused_topics: 'bw_weekly' }) } });
  assert.equal(s.pausedUntil, '2027-01-13');
  assert.equal(s.pausedTopics, 'bw_weekly');
  assert.equal(topicsLib.contactProp({ properties: asResend({ x: 'y' }) }, 'x'), 'y');
  assert.equal(topicsLib.contactProp({ properties: { x: 'y' } }, 'x'), 'y');
  assert.equal(topicsLib.contactProp({ properties: {} }, 'x'), null);
});

test('topic writes are a bare array of {id, subscription}', () => {
  const body = topicsLib.topicsPatchBody({ bw_weekly: true, money: false });
  assert.ok(Array.isArray(body));
  assert.deepEqual(body, [
    { id: EMAIL_TOPICS.bw_weekly.id, subscription: 'opt_in' },
    { id: EMAIL_TOPICS.money.id, subscription: 'opt_out' },
  ]);
  assert.throws(() => topicsLib.topicsPatchBody({ nope: true }));
});

test('client sends the topics PATCH as an array', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push({ url, init }); return new Response('{}', { status: 200 }); };
  const c = prefs.createPrefsClient({ apiKey: 'k', fetchImpl });
  await c.apply('c1', { topics: { bw_opening: false } });
  const t = calls.find((x) => x.url.endsWith('/contacts/c1/topics'));
  assert.ok(Array.isArray(JSON.parse(t.init.body)), 'body must be an array');
});

test('ending a pause by making a choice brings back what was on, then applies the choice', () => {
  const paused = state({
    contact: { properties: asResend({ paused_until: '2027-01-13', paused_topics: 'bw_weekly,show_updates,getting_started' }) },
    topics: optOut('bw_weekly', 'bw_opening', 'show_updates', 'getting_started'),
  });
  const p = prefs.planChange(paused, { type: 'set_topic', topic: 'bw_opening', on: true });
  assert.deepEqual(p.topics, { bw_weekly: true, bw_opening: true, show_updates: true, getting_started: true });
  assert.equal(p.pausedSegment, 'remove');
  const r = prefs.planChange(paused, { type: 'resume' });
  assert.deepEqual(r.topics, { bw_weekly: true, bw_opening: false, show_updates: true, getting_started: true }, 'resume uses the stored list, not the request');
});

test('stateAfter: the page shows the plan just applied, without re-reading Resend', () => {
  const s = state({ segs: [SEG.broadway] });
  const off = prefs.planChange(s, { type: 'set_topic', topic: 'bw_opening', on: false });
  const a = prefs.stateAfter(s, off);
  assert.equal(a.lists.find((l) => l.key === 'broadway').topics[1].on, false);
  assert.equal(s.lists.find((l) => l.key === 'broadway').topics[1].on, true, 'input untouched');
  const now = Date.parse('2026-12-14T12:00:00Z');
  const p = prefs.stateAfter(s, prefs.planChange(s, { type: 'pause' }, now));
  assert.equal(p.pausedUntil, '2027-01-13');
  assert.ok(p.lists.filter((l) => l.member).every((l) => l.topics.every((t) => !t.on)));
  const j = prefs.stateAfter(s, prefs.planChange(s, { type: 'join', list: 'money' }));
  assert.equal(j.lists.find((l) => l.key === 'money').member, true);
  const u = prefs.stateAfter(s, prefs.planChange(s, { type: 'unsubscribe_all' }));
  assert.equal(u.unsubscribed, true);
});

// Review findings (ship-check, Dec 14).
test('resume when not paused changes nothing (stale tab after the daily job resumed them)', () => {
  const s = state({ topics: optOut('bw_opening') });
  assert.deepEqual(prefs.planChange(s, { type: 'resume' }), { topics: {} });
});

test('pause with everything already off resumes to everything off', () => {
  const now = Date.parse('2026-12-14T12:00:00Z');
  const allOff = state({ topics: optOut('bw_weekly', 'bw_opening', 'show_updates', 'getting_started') });
  const p = prefs.planChange(allOff, { type: 'pause' }, now);
  assert.ok(p.properties.paused_topics, 'stores a non-empty marker');
  const paused = state({ contact: { properties: asResend({ paused_until: '2027-01-13', paused_topics: p.properties.paused_topics }) }, topics: optOut('bw_weekly', 'bw_opening', 'show_updates', 'getting_started') });
  const r = prefs.planChange(paused, { type: 'resume' });
  assert.ok(Object.values(r.topics).every((v) => v === false), JSON.stringify(r.topics));
});

test('unsubscribe from everything also stamps the Profitability sign-up', () => {
  const s = state({ segs: [SEG.broadway, SEG.money] });
  assert.equal(prefs.planChange(s, { type: 'unsubscribe_all' }).money, 'stamp');
  assert.equal(prefs.planChange(state(), { type: 'unsubscribe_all' }).money, undefined);
});

test('a write that 404s throws; a read that 404s means absent', async () => {
  const fetchImpl = async () => new Response('{"message":"not found"}', { status: 404 });
  const c = prefs.createPrefsClient({ apiKey: 'k', fetchImpl });
  assert.equal(await c.req('GET', '/contacts/x'), null);
  await assert.rejects(() => c.req('PATCH', '/contacts/x', {}));
  await assert.rejects(() => c.req('POST', '/contacts/x/segments/y'));
});

// BRO-9316 review: a pause must defer the getting-started emails, never end them.
test('pause then resume brings Getting started back on', () => {
  const st = state({});
  const pause = prefs.planChange(st, { type: 'pause' }, Date.parse('2026-12-14'));
  assert.equal(pause.topics.getting_started, false, 'a pause holds every email, this one too');
  assert.match(pause.properties.paused_topics, /~2$/, 'stored in the marked form');
  const paused = prefs.stateAfter(st, pause);
  const back = prefs.planResume(paused, paused.pausedTopics);
  assert.equal(back.topics.getting_started, true);
});

test('resume leaves alone a type the pause never touched', () => {
  const st = state({});
  // Old-form pause, stored before getting_started existed: only the on list.
  const legacy = prefs.planResume(st, 'bw_weekly,bw_opening');
  assert.equal(legacy.topics.bw_weekly, true);
  assert.equal(legacy.topics.fantasy === undefined || legacy.topics.fantasy === false, true);
  assert.ok(!('getting_started' in legacy.topics), 'a type added after an old pause is not switched off by resume');
  // New form: a type in neither list was added after the pause.
  const later = prefs.planResume(st, 'bw_weekly,off:bw_opening,~2');
  assert.equal(later.topics.bw_weekly, true);
  assert.equal(later.topics.bw_opening, false);
  assert.ok(!('getting_started' in later.topics));
  // Everything off at pause time stays off.
  const none = prefs.planResume(st, '-,off:bw_weekly,off:bw_opening,off:getting_started,~2');
  assert.equal(none.topics.bw_weekly, false);
  assert.equal(none.topics.getting_started, false);
});

// BRO-9316 review round 3 (Codex): the old reader splits on commas and turns
// on exactly the names it finds. A snapshot written now must still resume
// right under that reader if this code is rolled back.
test('a pause snapshot resumes correctly under the old reader too', () => {
  const s = state({ topics: optOut('bw_opening') });
  const stored = prefs.planChange(s, { type: 'pause' }, Date.parse('2026-12-14')).properties.paused_topics;
  const oldReader = (list, member) => Object.fromEntries(member.map((k) => [k, list.split(',').includes(k)]));
  assert.deepEqual(oldReader(stored, ['bw_weekly', 'bw_opening', 'show_updates', 'getting_started']),
    { bw_weekly: true, bw_opening: false, show_updates: true, getting_started: true });
  const allOff = prefs.planChange(state({ topics: optOut('bw_weekly', 'bw_opening', 'show_updates', 'getting_started') }), { type: 'pause' }, Date.parse('2026-12-14')).properties.paused_topics;
  assert.ok(!Object.values(oldReader(allOff, ['bw_weekly', 'bw_opening', 'show_updates', 'getting_started'])).some(Boolean), 'nothing comes back on');
});

test('extending an old-form pause keeps Getting started from staying off', () => {
  // Paused before getting_started existed (old on-only snapshot); the type is on.
  const st = state({ contact: { properties: { paused_until: '2026-12-20', paused_topics: 'bw_weekly' } }, topics: optOut('bw_weekly', 'bw_opening', 'show_updates') });
  const ext = prefs.planChange(st, { type: 'pause' }, Date.parse('2026-12-14'));
  assert.equal(ext.topics.getting_started, false, 'the extension holds it too');
  const back = prefs.planResume(prefs.stateAfter(st, ext), ext.properties.paused_topics);
  assert.equal(back.topics.getting_started, true, 'and resume brings it back');
  assert.equal(back.topics.bw_weekly, true);
  assert.equal(back.topics.bw_opening, false);
});

// BRO-9315: show updates are transactional topic sends, so "unsubscribe from
// everything" must switch that topic off as well, not rely on the global flag.
test('unsubscribe from everything also opts out per-person topics (show updates)', () => {
  const p = prefs.planChange(state(), { type: 'unsubscribe_all' });
  assert.equal(p.unsubscribed, true);
  assert.equal(p.topics.show_updates, false);
  assert.equal(p.topics.bw_weekly, undefined, 'list topics keep their switches so "keep the roundup" restores cleanly');
  const nc = prefs.planChange({ ...prefs.buildState({ contact: null }), exists: true }, { type: 'unsubscribe_all' });
  assert.equal(nc.unsubscribed, true);
  assert.equal(nc.topics.show_updates, false, 'a reader on no list is covered too');
});

test('siteKeyCheck: 200 ok, 401 mismatch, 503 no-site-key, anything else unreachable', async () => {
  const key = 'k'.repeat(64);
  const seen = [];
  const at = (status) => async (url) => { seen.push(url); return new Response('{}', { status }); };
  assert.equal(await tok.siteKeyCheck(key, { fetchImpl: at(200) }), 'ok');
  assert.equal(await tok.siteKeyCheck(key, { fetchImpl: at(401) }), 'mismatch');
  assert.equal(await tok.siteKeyCheck(key, { fetchImpl: at(503) }), 'no-site-key');
  assert.equal(await tok.siteKeyCheck(key, { fetchImpl: at(502) }), 'unreachable');
  assert.equal(await tok.siteKeyCheck(key, { fetchImpl: async () => { throw new Error('down'); } }), 'unreachable');
  const u = new URL(seen[0]);
  assert.equal(u.pathname, '/api/email-prefs');
  assert.equal(u.searchParams.get('check'), '1');
  assert.ok(tok.verifyToken(u.searchParams.get('e'), u.searchParams.get('t'), key).ok);
});
