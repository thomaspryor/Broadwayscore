// BRO-9347: a show-updates reader with an account but no Resend contact clicked
// "unsubscribe" and nothing was stored (change() returned not-found, the one-click
// route answered 200). The opt-out must now create the contact and write the topic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { change } from '../../src/lib/email-prefs-server';

function fakeClient() {
  const contact: { id: string; email: string; unsubscribed: boolean } | null = null;
  const calls: string[] = [];
  const applied: unknown[] = [];
  const prefs = require('../../src/lib/email-prefs.js');
  return {
    calls, applied,
    async readState() {
      calls.push('read');
      return contact ? { raw: { contact }, state: prefs.buildState({ contact, topics: [], segmentIds: [] }) } : { raw: null, state: prefs.buildState({ contact: null }) };
    },
    // Like Resend: the new contact is not readable yet, but the create returns its id.
    async createContact(email: string) { calls.push(`create:${email}`); return { object: 'contact', id: 'c1' }; },
    async apply(id: string, plan: unknown) { calls.push(`apply:${id}`); applied.push(plan); },
    async req() { return null; },
  };
}

test('opting out of show updates as a non-contact creates the contact and stores the opt-out', async () => {
  const c = fakeClient();
  const out = await change(c as never, 'reader@example.com', { type: 'set_topic', topic: 'show_updates', on: false });
  assert.ok(!('error' in out), JSON.stringify(out));
  assert.deepEqual(c.calls, ['read', 'create:reader@example.com', 'apply:c1'], 'writes to the created id without waiting to read it back');
  assert.deepEqual((c.applied[0] as { topics: Record<string, boolean> }).topics, { show_updates: false });
});

test('unsubscribe from everything as a non-contact marks the new contact unsubscribed', async () => {
  const c = fakeClient();
  const out = await change(c as never, 'reader@example.com', { type: 'unsubscribe_all' });
  assert.ok(!('error' in out), JSON.stringify(out));
  assert.equal((c.applied[0] as { unsubscribed?: boolean }).unsubscribed, true);
});

test('a rejected action for a non-contact creates nothing', async () => {
  const c = fakeClient();
  const out = await change(c as never, 'reader@example.com', { type: 'set_topic', topic: 'bw_weekly', on: false });
  assert.ok('error' in out);
  assert.deepEqual(c.calls, ['read']);
});
