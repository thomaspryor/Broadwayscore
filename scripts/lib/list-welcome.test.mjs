// BRO-9313: one-time welcome for people who join the email list without an account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const lw = require('./list-welcome.js');
const { voiceProblems } = require('./reader-voice.js');

const NOW = new Date('2026-12-14T12:00:00Z');
const base = { sendFrom: '2026-12-13T00:00:00Z', now: NOW, welcomed: new Set(), accountEmails: new Set() };
const sub = (email, extra = {}) => ({ email, source: 'footer', _date: '2026-12-14T10:00:00Z', ...extra });

test('switch: on from Tom\'s yes (Dec 14) with no backfill; null turns it off', () => {
  assert.ok(Date.parse(lw.LIST_WELCOME_SEND_FROM) >= Date.parse('2026-12-14T15:28:00Z'), 'no sign-up before Tom\'s yes is welcomed');
  assert.deepEqual(lw.planListWelcomes({ ...base, sendFrom: null, submissions: [sub('a@gmail.com')], onListByMarket: { broadway: new Set(['a@gmail.com']), 'west-end': new Set() } }), []);
});

test('welcomes list-only sign-ups once, and skips accounts, sign-ins, old and off-list', () => {
  const bw = new Set(['fix@gmail.com', 'a@gmail.com', 'acct@gmail.com', 'auth@gmail.com', 'old@gmail.com', 'done@gmail.com', 'leave@me.alone', 'unsub@gmail.com', 'both@gmail.com']);
  const plan = lw.planListWelcomes({
    ...base,
    onListByMarket: { broadway: bw, 'west-end': new Set(['we@gmail.com', 'both@gmail.com']) },
    unsubscribed: new Set(['unsub@gmail.com']),
    accountEmails: new Set(['acct@gmail.com']),
    welcomed: new Set([lw.welcomeKey('done@gmail.com')]),
    submissions: [
      sub('A@Gmail.com', { firstName: 'ann lee' }),
      sub('a@gmail.com', { source: 'header' }),
      sub('acct@gmail.com'),
      sub('auth@gmail.com', { source: 'auth-auto' }),
      sub('old@gmail.com', { _date: '2026-12-12T10:00:00Z' }),
      sub('done@gmail.com'),
      sub('gone@gmail.com'),
      sub('we@gmail.com', { market: 'west-end' }),
      sub('leave@me.alone'),
      sub('unsub@gmail.com'),
      // Joined West End then left it again: no West End welcome.
      sub('both@gmail.com', { market: 'west-end' }),
      sub('both@gmail.com', { market: 'west-end', action: 'unsubscribe' }),
      // On the Broadway list already, but this sign-up was West End and they are not on that list.
      sub('acct2@gmail.com', { market: 'west-end' }),
      // Typed with a typo; the list holds the fix, and so does the welcome.
      sub('fix@gmail.con'),
    ],
  });
  assert.deepEqual(plan.map((p) => p.email), ['a@gmail.com', 'we@gmail.com', 'fix@gmail.com']);
  assert.equal(plan[0].firstName, 'Ann');
  assert.deepEqual(plan[1].markets, ['west-end']);
});

test('the email is in Tom\'s voice, says what they get, links a show, and has an unsubscribe line', () => {
  const top = { title: 'Downstate', score: 87, openedThisYear: true, url: 'https://broadwayscorecard.com/show/downstate?utm_source=list_welcome&utm_medium=email&utm_campaign=list_welcome' };
  for (const markets of [['broadway'], ['west-end'], ['broadway', 'west-end']]) {
    const m = lw.buildListWelcomeEmail({ email: 'pat@gmail.com', firstName: 'Pat', markets, topShow: top });
    assert.deepEqual(voiceProblems(m.text), [], markets.join('+'));
    assert.deepEqual(m.problems, []);
    assert.doesNotMatch(m.text + m.html + m.subject, /—|™/);
    assert.match(m.text, /^Hi Pat,/);
    assert.match(m.text, /reply\. It comes straight to me/);
    assert.match(m.text, /\n\nTom$/);
    assert.match(m.text, /opening night/);
    assert.ok(m.text.includes(top.url));
    assert.match(m.html, /\/unsubscribe\?email=pat%40gmail\.com/);
  }
  // A show title with a dash or a trademark sign doesn't hold the welcome.
  assert.deepEqual(lw.buildListWelcomeEmail({ email: 'p@x.com', topShow: { ...top, title: 'Show\u2122 \u2014 Live' } }).problems, []);
  const we = lw.buildListWelcomeEmail({ email: 'p@x.com', markets: ['west-end'] });
  assert.match(we.subject, /West End Scorecard/);
  assert.match(we.text, /^Hi there,/);
  assert.doesNotMatch(we.text, /Sunday/);
  assert.match(we.html, /market=west-end/);
});

test('top show: open, in the market, 10+ reviews, prefers one that opened this year', () => {
  const now = new Date('2026-12-14T00:00:00Z');
  const shows = [
    { id: 'old', t: 'Old Hit', s: 'old-hit', st: 'open', od: '2015-08-06', cs: 91, cr: { rc: 40 } },
    { id: 'new', t: 'New One', s: 'new-one', st: 'open', od: '2026-04-01', cs: 85.6, cr: { rc: 30 } },
    { id: 'thin', t: 'Thin', s: 'thin', st: 'open', od: '2026-10-01', cs: 95, cr: { rc: 4 } },
    { id: 'shut', t: 'Shut', s: 'shut', st: 'closed', od: '2026-05-01', cs: 99, cr: { rc: 30 } },
    { id: 'ldn', t: 'London', s: 'london', st: 'open', od: '2026-06-01', cs: 90, cr: { rc: 20 } },
  ];
  const cat = new Map([['old', 'broadway'], ['new', 'broadway'], ['thin', 'broadway'], ['shut', 'broadway'], ['ldn', 'west-end']]);
  assert.deepEqual(lw.pickTopShow(shows, cat, 'broadway', now), { title: 'New One', score: 86, url: 'https://broadwayscorecard.com/show/new-one?utm_source=list_welcome&utm_medium=email&utm_campaign=list_welcome', openedThisYear: true });
  // The wording matches the pick: "to open this year" for a recent show, so it never overclaims.
  const m = lw.buildListWelcomeEmail({ email: 'p@x.com', topShow: lw.pickTopShow(shows, cat, 'broadway', now) });
  assert.match(m.text, /best-reviewed show to open in the last year is New One/);
  const old = lw.buildListWelcomeEmail({ email: 'p@x.com', topShow: lw.pickTopShow(shows.filter((s) => s.id !== 'new' && s.id !== 'thin'), cat, 'broadway', now) });
  assert.match(old.text, /best-reviewed show running right now is Old Hit/);
  assert.equal(lw.pickTopShow(shows, cat, 'west-end', now).title, 'London');
  assert.equal(lw.pickTopShow([], cat, 'broadway', now), null);
});

test('idempotency key never carries the address', () => {
  const k = lw.idempotencyKeyFor('Pat@Gmail.com');
  assert.equal(k, lw.idempotencyKeyFor('pat@gmail.com'));
  assert.doesNotMatch(k, /@|pat/i);
});
