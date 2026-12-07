// BRO-8921: every morning-digest decision card links to the Claude session that asked, so the owner
// can ask it questions instead of using Linear. Requires the real builders and renderer (CLAUDE.md §15).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildDecisionsSection } = require('./owner-decision-notify.js');
const { buildAwaitingOwnerRows } = require('./owner-approval-channel.js');
const { renderNamedDigestBlock } = require('./autonomous-email-render.js');
const { isSessionUrl, askingSessionUrlOfIssue } = require('./owner-decision-session-link.js');

const SESSION = 'https://claude.ai/code/session_01RUGH9qAMgu9x9CzFYNEBzY';
const NOW = new Date('2026-12-07T12:00:00Z');
const description = 'DECISION NEEDED: Keep the rule?\nWhy this is your call: standing rule.\nOption A - allow: unlocks shows / dates may be off\nOption B - keep: no guesses / season stays failed\nMy recommendation: A because coverage.\nDefault: nothing changes.';
const card = (id, comments, createdAt = '2026-12-06T00:00:00Z') => ({
  identifier: id, title: `DECISION NEEDED: ${id}`, url: `https://linear.app/x/issue/${id}`, createdAt, description,
  comments: { nodes: comments },
});
const withSession = [{ body: `Claimed by ${SESSION}\nworking on it`, createdAt: '2026-12-06T01:00:00Z' }];

test('isSessionUrl accepts only plain claude.ai/code/session_ URLs', () => {
  assert.equal(isSessionUrl(SESSION), true);
  for (const bad of [null, '', 'https://evil.example/code/session_abc', `${SESSION}"><script>`, 'http://claude.ai/code/session_abc', 'https://claude.ai/code/session_abc/extra']) {
    assert.equal(isSessionUrl(bad), false, String(bad));
  }
});

test('askingSessionUrlOfIssue reads the issue comments and tolerates missing ones', () => {
  assert.equal(askingSessionUrlOfIssue(card('BRO-1', withSession)), SESSION);
  assert.equal(askingSessionUrlOfIssue(card('BRO-2', [{ body: 'no session here' }])), null);
  assert.equal(askingSessionUrlOfIssue({ identifier: 'BRO-3' }), null);
  assert.equal(askingSessionUrlOfIssue(null), null);
});

test('the decisions section carries sessionUrl and the full card links to it', () => {
  const section = buildDecisionsSection([card('BRO-10', withSession), card('BRO-11', [])], { now: NOW, secret: '' });
  const [a, b] = section.items;
  assert.equal(a.sessionUrl, SESSION);
  assert.equal(b.sessionUrl, null);
  const html = renderNamedDigestBlock('Decisions waiting on you', section, { actionCards: true });
  assert.equal((html.match(/Ask Claude about this/g) || []).length, 1, 'only the card with a session gets the link');
  assert.ok(html.includes(`href="${SESSION}"`));
});

test('a compact (older) card keeps the session link too', () => {
  const old = card('BRO-12', withSession, '2026-10-01T00:00:00Z');
  const section = buildDecisionsSection([old], { now: NOW, secret: '' });
  const html = renderNamedDigestBlock('Decisions waiting on you', section, { actionCards: true, compactOld: true });
  assert.match(html, />Open</, 'compact shape is in use');
  assert.ok(html.includes(`href="${SESSION}"`));
});

test('awaiting-owner rows carry sessionUrl and render the link', () => {
  const issue = { ...card('BRO-13', withSession), labels: { nodes: [{ name: 'awaiting-owner' }] } };
  const rows = buildAwaitingOwnerRows([issue], { now: NOW, secret: '' });
  assert.equal(rows[0].sessionUrl, SESSION);
  const html = renderNamedDigestBlock('Waiting on your approval', { bannerText: '1', items: rows }, { actionCards: true });
  assert.ok(html.includes(`href="${SESSION}"`));
});

test('a non-session URL on an item is never linked', () => {
  const html = renderNamedDigestBlock('Decisions waiting on you', {
    bannerText: '1', items: [{ title: 'Q?', identifier: 'BRO-14', url: 'https://linear.app/x/issue/BRO-14', sessionUrl: 'https://evil.example/x' }],
  }, { actionCards: true });
  assert.doesNotMatch(html, /evil\.example/);
  assert.doesNotMatch(html, /Ask Claude about this/);
});

test('an item with a session but no card URL and no answer buttons still shows the link', () => {
  const html = renderNamedDigestBlock('Decisions waiting on you', {
    bannerText: '1', items: [{ title: 'Q?', sessionUrl: SESSION }],
  }, { actionCards: true });
  assert.ok(html.includes(`href="${SESSION}"`));
});
