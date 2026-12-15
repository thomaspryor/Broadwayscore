'use strict';
/**
 * email-topics.js (BRO-9315): the reader email types, as Resend "topics".
 *
 * Resend contacts are global (audiences became segments), so a contact's
 * `unsubscribed` flag stops EVERY broadcast. Before topics, any footer link
 * (opening night, Sunday roundup, West End, Profitability, fantasy) took the
 * reader off everything. A broadcast created with `topic_id` instead goes only
 * to contacts who have not opted out of that topic, and its
 * {{{RESEND_UNSUBSCRIBE_URL}}} page lets the reader drop just that topic.
 *
 * Topics were created 2026-12-14 with default_subscription "opt_in" (every
 * contact starts subscribed; that default can never change), visibility public.
 * Ids are not secrets: an id alone cannot read or send anything.
 *
 * Shared by scripts (require) and the site (import). Every broadcast creator
 * must pass topicIdFor(...) as topic_id; tests/unit/broadcast-topic-guard
 * fails a broadcast payload without one.
 */

const EMAIL_TOPICS = Object.freeze({
  bw_weekly: { id: '5e0eacc1-2ba8-42e1-99b6-352daca613e4', name: 'Broadway: Sunday roundup' },
  bw_opening: { id: '2819a50b-a289-4d2d-94ab-a8b4192a2661', name: 'Broadway: opening night scores' },
  we_weekly: { id: '504afca8-9b1a-48c0-b4b7-7c1e9509e423', name: 'West End: Sunday roundup' },
  we_opening: { id: '2d2a8239-c2c0-40cf-a7dd-ec01f3018007', name: 'West End: opening night scores' },
  money: { id: 'a7f00f29-0d9b-4b06-b42c-78b932942e6b', name: 'Profitability Scorecard' },
  fantasy: { id: 'cfedcb51-c08b-4a73-9b82-cf2737d22b63', name: 'Broadway Fantasy League' },
  // BRO-9318: one weekly per-person email about followed / want-to-see shows.
  // Sent transactionally with topic_id, so Resend skips anyone opted out.
  show_updates: { id: '9b6b0f2b-b73a-463c-bf7b-b881517e0f31', name: 'Show updates' },
  // BRO-9316: the getting-started emails a new account gets in its first two
  // weeks (scripts/send-welcome-series.js). Sent transactionally with topic_id.
  getting_started: { id: '057b0548-84e1-4ade-8ad0-f50f1c8b4ea8', name: 'Getting started' },
});

const isLondon = (market) => market === 'west-end' || market === 'off-west-end';

/**
 * Topic key for a reader email.
 * @param {'weekly'|'opening'|'money'|'fantasy'|'show_updates'|'getting_started'} kind
 * @param {string} [market] 'broadway' (default) | 'west-end' | 'off-west-end'
 */
function topicKeyFor(kind, market) {
  if (kind === 'money' || kind === 'fantasy' || kind === 'show_updates' || kind === 'getting_started') return kind;
  if (kind !== 'weekly' && kind !== 'opening') throw new Error(`Unknown email kind "${kind}"`);
  return `${isLondon(market) ? 'we' : 'bw'}_${kind}`;
}

/** Resend topic id for a reader email. Throws on an unknown kind, never returns undefined. */
function topicIdFor(kind, market) {
  return EMAIL_TOPICS[topicKeyFor(kind, market)].id;
}

/** Footer line shared by every broadcast footer: honest about what each link does. */
const FOOTER_PREFS_LABEL = 'Choose which emails you get';

/**
 * Body for PATCH /contacts/{id}/topics. Resend wants a bare ARRAY here; an
 * object like {topics: [...]} is refused with a 422 (found by the BRO-9315
 * end-to-end run). Every topic write goes through this one function.
 * @param {Record<string, boolean>} onByKey topic key -> subscribed?
 */
function topicsPatchBody(onByKey) {
  return Object.entries(onByKey).map(([k, on]) => {
    if (!EMAIL_TOPICS[k]) throw new Error(`Unknown topic "${k}"`);
    return { id: EMAIL_TOPICS[k].id, subscription: on ? 'opt_in' : 'opt_out' };
  });
}

/**
 * One contact property's value. Resend returns custom properties as
 * {value, type} objects on GET, while writes take plain values.
 */
function contactProp(contact, key) {
  const v = contact && contact.properties ? contact.properties[key] : undefined;
  if (v && typeof v === 'object' && 'value' in v) return v.value == null ? null : String(v.value);
  return v == null ? null : String(v);
}

module.exports = { EMAIL_TOPICS, topicKeyFor, topicIdFor, FOOTER_PREFS_LABEL, topicsPatchBody, contactProp };
