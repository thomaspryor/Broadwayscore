'use strict';
/**
 * email-prefs.js (BRO-9315): what a reader's email settings are, and how each
 * choice on /email-settings changes them in Resend. Resend is the one record
 * of who gets what: the page, the daily job and the broadcasts all read it.
 *
 * Pure planning (planChange) is separate from the Resend calls
 * (createPrefsClient) so tests exercise the decisions without a network.
 */
const { EMAIL_TOPICS, topicsPatchBody, contactProp } = require('./email-topics.js');
const { normalizeEmail, TOKEN_PROPERTY } = require('./email-prefs-token.js');

/** Reader lists (Resend segments) and the email types each one gets. */
const LISTS = Object.freeze([
  { key: 'broadway', segmentId: '472ec5ef-d7cc-4c48-8007-c0a6a302e7a4', topics: ['bw_weekly', 'bw_opening'] },
  { key: 'west-end', segmentId: '0b17260b-6a72-4a5a-a700-7b7526f18d87', topics: ['we_weekly', 'we_opening'], joinable: true },
  { key: 'money', segmentId: '8896da5c-a3a9-42d0-8491-99a4c770e241', topics: ['money'], joinable: true },
  { key: 'fantasy', segmentId: '4fcd672e-e925-436c-95df-4df17ce67b42', topics: ['fantasy'] },
  // BRO-9318: per-person show news goes to anyone following a show, list or not.
  { key: 'shows', segmentId: null, topics: ['show_updates'], always: true },
  // BRO-9316: the getting-started emails for new accounts.
  { key: 'account', segmentId: null, topics: ['getting_started'], always: true },
]);
const PAUSED_SEGMENT_ID = 'eee3c658-39ce-4462-ad1c-e4f3584d31e7';
const PAUSE_DAYS = 30;
const NOTHING_ON = '-';
const WEEKLY_TOPICS = ['bw_weekly', 'we_weekly'];
const TOPIC_KEYS = Object.keys(EMAIL_TOPICS);
const topicKeyById = Object.fromEntries(TOPIC_KEYS.map((k) => [EMAIL_TOPICS[k].id, k]));

/**
 * Shape the page shows, from what Resend says about one contact.
 * @param {{contact: object|null, topics: Array<{id, subscription}>, segmentIds: string[]}} raw
 */
function buildState({ contact, topics = [], segmentIds = [] }) {
  if (!contact) {
    // Not a Resend contact yet, e.g. an account holder who only gets show updates
    // (BRO-9347). They still get every `always` list, so the page must offer its
    // switches; the first change creates the contact (change() in email-prefs-server).
    const lists = LISTS.filter((l) => l.always || l.joinable).map((l) => ({
      key: l.key,
      member: Boolean(l.always),
      joinable: Boolean(l.joinable),
      topics: l.topics.map((k) => ({ key: k, on: true })),
    }));
    return { exists: false, unsubscribed: false, pausedUntil: null, pausedTopics: null, lists };
  }
  const segs = new Set(segmentIds);
  const on = {};
  for (const k of TOPIC_KEYS) on[k] = true; // opt_in topics: subscribed unless opted out
  for (const t of topics) {
    const k = topicKeyById[t.id];
    if (k) on[k] = t.subscription !== 'opt_out';
  }
  const until = contactProp(contact, 'paused_until');
  const pausedUntil = until && Date.parse(until) ? until : null;
  const lists = LISTS.map((l) => ({
    key: l.key,
    member: Boolean(l.always) || segs.has(l.segmentId),
    joinable: Boolean(l.joinable),
    topics: l.topics.map((k) => ({ key: k, on: Boolean(on[k]) })),
  })).filter((l) => l.member || l.joinable);
  const pausedTopics = pausedUntil ? contactProp(contact, 'paused_topics') : null;
  return { exists: true, unsubscribed: Boolean(contact.unsubscribed), pausedUntil, pausedTopics, lists };
}

const memberTopicKeys = (state) => state.lists.filter((l) => l.member).flatMap((l) => l.topics.map((t) => t.key));
const onTopicKeys = (state) => state.lists.filter((l) => l.member).flatMap((l) => l.topics.filter((t) => t.on).map((t) => t.key));

/**
 * Decide the Resend writes for one choice. Pure.
 * Returns { topics: {key: bool}, unsubscribed?: bool, properties?: object,
 *           pausedSegment?: 'add'|'remove', joinSegment?: string, money?: 'stamp'|'clear', error? }.
 *
 * Rules:
 * - Any choice made while paused ends the pause first (the reader is here,
 *   deciding): what they had on before the pause comes back, then the choice applies.
 * - Turning something on after "unsubscribe from everything" resubscribes the
 *   reader with ONLY what they picked on; their other types are switched off,
 *   so leaving and coming back never silently restores every email.
 */
function planChange(state, action, now = Date.now()) {
  const out = { topics: {} };
  if (!state || !state.exists) return { error: 'not-found' };
  const member = new Set(memberTopicKeys(state));
  const endPause = () => {
    if (!state.pausedUntil) return;
    Object.assign(out, planResume(state, state.pausedTopics));
  };
  const resubscribeWith = (keep) => {
    out.unsubscribed = false;
    for (const k of member) out.topics[k] = keep.includes(k);
  };

  switch (action && action.type) {
    case 'set_topic': {
      const k = action.topic;
      if (!TOPIC_KEYS.includes(k) || !member.has(k)) return { error: 'bad-topic' };
      endPause();
      if (state.unsubscribed) {
        if (!action.on) return out; // already getting nothing
        resubscribeWith([k]);
      } else {
        out.topics[k] = Boolean(action.on);
      }
      if (k === 'money') out.money = action.on ? 'clear' : 'stamp';
      return out;
    }
    case 'sunday_only': {
      endPause();
      const keep = WEEKLY_TOPICS.filter((k) => member.has(k));
      if (!keep.length) return { error: 'no-weekly' };
      if (state.unsubscribed) resubscribeWith(keep);
      else for (const k of member) out.topics[k] = keep.includes(k);
      if (member.has('money')) out.money = 'stamp';
      return out;
    }
    case 'pause': {
      if (state.unsubscribed) return { error: 'unsubscribed' };
      const until = new Date(now + PAUSE_DAYS * 86400000).toISOString().slice(0, 10);
      out.properties = { paused_until: until };
      // Remember every type's state so resume restores exactly that and leaves
      // alone any type added after the pause (it was never switched off by it).
      // NOTHING_ON: a pause taken with every type already off must resume to all off, never all on.
      if (!state.pausedUntil) {
        const wasOn = onTopicKeys(state);
        out.properties.paused_topics = encodePaused(wasOn, [...member].filter((k) => !wasOn.includes(k)));
      } else {
        // Extending a pause keeps its snapshot. An old-form snapshot doesn't
        // name types added since, so record any of those still on now, or
        // switching them off below would outlast the resume (BRO-9316 review).
        const prev = decodePaused(state.pausedTopics);
        const stillOn = prev && prev.legacy ? ADDED_AFTER_LEGACY_PAUSES.filter((k) => onTopicKeys(state).includes(k)) : [];
        if (stillOn.length) {
          const on = [...prev.on, ...stillOn];
          out.properties.paused_topics = encodePaused(on, [...member].filter((k) => !on.includes(k)));
        }
      }
      for (const k of member) out.topics[k] = false;
      out.pausedSegment = 'add';
      return out;
    }
    case 'resume':
      // Not paused (the daily job got there first, or a stale tab): nothing to restore.
      // Restoring here would switch every type back on, undoing earlier opt-outs.
      if (!state.pausedUntil) return out;
      return planResume(state, state.pausedTopics);
    case 'unsubscribe_all':
      endPause();
      out.unsubscribed = true;
      // Per-person emails (show updates) are transactional sends scoped by topic, so
      // opt those topics out too instead of relying on the global flag reaching them (BRO-9315).
      for (const l of LISTS) if (l.always) for (const k of l.topics) if (member.has(k)) out.topics[k] = false;
      // Also stamp the Profitability sign-up, so a pending money welcome email never goes out.
      if (member.has('money')) out.money = 'stamp';
      return out;
    case 'keep_roundup': {
      const keep = WEEKLY_TOPICS.filter((k) => member.has(k));
      if (!keep.length) return { error: 'no-weekly' };
      endPause();
      resubscribeWith(keep);
      return out;
    }
    case 'join': {
      const list = LISTS.find((l) => l.key === action.list && l.joinable);
      if (!list) return { error: 'bad-list' };
      endPause();
      if (state.unsubscribed) out.unsubscribed = false;
      if (state.unsubscribed) for (const k of member) out.topics[k] = false;
      out.joinSegment = list.segmentId;
      for (const k of list.topics) out.topics[k] = true;
      if (list.key === 'money') out.money = 'clear';
      return out;
    }
    default:
      return { error: 'bad-action' };
  }
}

/**
 * Types that came after the first pauses were stored in the old "on only"
 * form. Such a pause never switched them off, so resume must not either.
 */
const ADDED_AFTER_LEGACY_PAUSES = ['getting_started'];
const PAUSE_FORMAT_MARK = '~2';

/**
 * The stored pause snapshot: one comma list, so the old reader (which turns on
 * exactly the names it finds and everything else off) still resumes correctly
 * if this code is rolled back. Types that were off carry an "off:" prefix the
 * old reader never matches; the mark says every touched type is named.
 */
function encodePaused(on, off) {
  return [...(on.length ? on : [NOTHING_ON]), ...off.map((k) => `off:${k}`), PAUSE_FORMAT_MARK].join(',');
}
/** { on, off, legacy } from a stored snapshot, or null when there is none. */
function decodePaused(stored) {
  if (typeof stored !== 'string' || !stored) return null;
  const parts = stored.split(',').filter(Boolean);
  return {
    on: parts.filter((k) => k !== NOTHING_ON && k !== PAUSE_FORMAT_MARK && !k.startsWith('off:')),
    off: parts.filter((k) => k.startsWith('off:')).map((k) => k.slice(4)),
    legacy: !parts.includes(PAUSE_FORMAT_MARK),
  };
}

/**
 * Restore a paused reader from the stored snapshot (null = all member topics
 * back on). A type the snapshot doesn't name is left as it is.
 */
function planResume(state, pausedTopics) {
  const member = memberTopicKeys(state);
  const out = { topics: {}, properties: { paused_until: null, paused_topics: null }, pausedSegment: 'remove' };
  const snap = decodePaused(pausedTopics);
  if (!snap) {
    for (const k of member) out.topics[k] = true;
    return out;
  }
  if (!snap.legacy) {
    for (const k of member) {
      if (snap.on.includes(k)) out.topics[k] = true;
      else if (snap.off.includes(k)) out.topics[k] = false;
    }
    return out;
  }
  for (const k of member) {
    if (snap.on.includes(k)) out.topics[k] = true;
    else if (!ADDED_AFTER_LEGACY_PAUSES.includes(k)) out.topics[k] = false;
  }
  return out;
}

/**
 * The state after a plan is applied, worked out from the plan itself. Resend
 * reads lag its writes by a moment (the live end-to-end run read a toggle back
 * as unchanged right after setting it), so the page must not re-read to learn
 * what it just did. Pure.
 */
function stateAfter(state, plan, now = Date.now()) {
  const next = JSON.parse(JSON.stringify(state));
  const joined = plan.joinSegment ? LISTS.find((l) => l.segmentId === plan.joinSegment) : null;
  for (const l of next.lists) {
    if (joined && l.key === joined.key) l.member = true;
    for (const t of l.topics) if (plan.topics && t.key in plan.topics) t.on = Boolean(plan.topics[t.key]);
  }
  if (plan.unsubscribed !== undefined) next.unsubscribed = plan.unsubscribed;
  if (plan.properties && 'paused_until' in plan.properties) {
    next.pausedUntil = plan.properties.paused_until || null;
    next.pausedTopics = next.pausedUntil ? (plan.properties.paused_topics ?? state.pausedTopics ?? null) : null;
  }
  return next;
}

/** True when a stored pause has run out. */
function pauseIsDue(pausedUntil, now = Date.now()) {
  const t = Date.parse(pausedUntil || '');
  return Number.isFinite(t) && t <= now;
}

/**
 * Thin Resend client for this feature. Retries a 429 (Retry-After) twice.
 * @param {{apiKey: string, fetchImpl?: Function, gapMs?: number}} o
 */
function createPrefsClient({ apiKey, fetchImpl = fetch, gapMs = 0, settleMs = 400 }) {
  if (!apiKey) throw new Error('email-prefs: RESEND_API_KEY missing');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function req(method, path, body) {
    for (let attempt = 0; ; attempt++) {
      if (gapMs) await sleep(gapMs);
      const res = await fetchImpl(`https://api.resend.com${path}`, {
        method,
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (res.status === 429 && attempt < 2) {
        const wait = Number(res.headers.get('retry-after')) || 1;
        await sleep(Math.min(wait, 5) * 1000);
        continue;
      }
      const text = await res.text();
      let json = null;
      try { json = text ? JSON.parse(text) : null; } catch { json = null; }
      // 404 means "absent" only for reads, and for leaving a segment the contact is not in.
      // A write that 404s did not happen: throw, so the page never shows it as saved.
      if (res.status === 404 && (method === 'GET' || method === 'DELETE')) return null;
      if (!res.ok) {
        const err = new Error(`Resend ${res.status} on ${method} ${path.replace(/[^/]+@[^/]+/, '<email>')}`);
        err.status = res.status;
        throw err;
      }
      return json;
    }
  }

  async function readState(email) {
    const e = normalizeEmail(email);
    const contact = await req('GET', `/contacts/${encodeURIComponent(e)}`);
    if (!contact) return { raw: null, state: buildState({ contact: null }) };
    const topics = (await req('GET', `/contacts/${contact.id}/topics`)) || { data: [] };
    const segs = (await req('GET', `/contacts/${contact.id}/segments`)) || { data: [] };
    const raw = { contact, topics: topics.data || [], segmentIds: (segs.data || []).map((s) => s.id) };
    return { raw, state: buildState(raw) };
  }

  /** Apply a planChange result. Order: segment joins, flags/properties, topics, pause segment. */
  async function apply(contactId, plan) {
    if (plan.joinSegment) await req('POST', `/contacts/${contactId}/segments/${plan.joinSegment}`);
    const patch = {};
    if (plan.unsubscribed !== undefined) patch.unsubscribed = plan.unsubscribed;
    if (plan.properties) patch.properties = plan.properties;
    if (Object.keys(patch).length) await req('PATCH', `/contacts/${contactId}`, patch);
    const topics = topicsPatchBody(plan.topics || {});
    if (topics.length) await req('PATCH', `/contacts/${contactId}/topics`, topics);
    if (plan.pausedSegment === 'add') await req('POST', `/contacts/${contactId}/segments/${PAUSED_SEGMENT_ID}`);
    if (plan.pausedSegment === 'remove') await req('DELETE', `/contacts/${contactId}/segments/${PAUSED_SEGMENT_ID}`);
    if (topics.length && !(await settle(contactId, topics))) console.warn('[email-prefs] topic write not readable yet after settle wait');
  }

  /**
   * Resend topic reads lag writes by up to about a second (measured Dec 14:
   * 200-750 ms). Wait until a read shows the write, so the reader's next tap
   * (say, Pause right after a toggle) plans from what is really stored.
   */
  async function settle(contactId, written, tries = 8) {
    const want = new Map(written.map((t) => [t.id, t.subscription]));
    for (let i = 0; i < tries; i++) {
      let r;
      // The write already happened: a failed check must not turn it into an error for the reader.
      try { r = await req('GET', `/contacts/${contactId}/topics`); } catch { return false; }
      const got = new Map(((r && r.data) || []).map((t) => [t.id, t.subscription]));
      if ([...want].every(([id, sub]) => got.get(id) === sub)) return true;
      await sleep(settleMs);
    }
    return false;
  }

  /** Create a bare contact (no segment, so no broadcast list) so a choice has somewhere to live. */
  async function createContact(email) {
    return req('POST', '/contacts', { email: normalizeEmail(email) });
  }

  async function setToken(email, token) {
    return req('PATCH', `/contacts/${encodeURIComponent(normalizeEmail(email))}`, { properties: { [TOKEN_PROPERTY]: token } });
  }

  async function listContacts(path) {
    const out = [];
    let after = null;
    for (let i = 0; i < 200; i++) {
      const q = `limit=100${after ? `&after=${after}` : ''}`;
      const j = await req('GET', `${path}${path.includes('?') ? '&' : '?'}${q}`);
      const data = (j && j.data) || [];
      out.push(...data);
      if (!j || !j.has_more || !data.length) return out;
      after = data[data.length - 1].id;
    }
    throw new Error('email-prefs: contact list exceeded page cap');
  }

  return { req, readState, apply, createContact, setToken, listContacts };
}

/** user@example.com -> us•••@example.com (what the page prints). */
function maskEmail(email) {
  const e = normalizeEmail(email);
  const [user, domain] = e.split('@');
  if (!domain) return '';
  return `${user.slice(0, 2)}•••@${domain}`;
}

module.exports = {
  LISTS, PAUSED_SEGMENT_ID, PAUSE_DAYS, WEEKLY_TOPICS,
  buildState, planChange, planResume, stateAfter, pauseIsDue, createPrefsClient, maskEmail,
};
