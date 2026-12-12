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
const withSession = [{ body: `DECISION NEEDED: Keep the rule?\n<!-- session: ${SESSION} -->`, createdAt: '2026-12-06T01:00:00Z' }];

test('isSessionUrl accepts only plain claude.ai/code/session_ URLs', () => {
  assert.equal(isSessionUrl(SESSION), true);
  for (const bad of [null, '', 'https://evil.example/code/session_abc', `${SESSION}"><script>`, 'http://claude.ai/code/session_abc', 'https://claude.ai/code/session_abc/extra']) {
    assert.equal(isSessionUrl(bad), false, String(bad));
  }
});

test('askingSessionUrlOfIssue reads the issue comments and tolerates missing ones', () => {
  assert.equal(askingSessionUrlOfIssue(card('BRO-1', withSession), { now: NOW }), SESSION);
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
  assert.equal((html.match(/Talk to Claude about this/g) || []).length, 1, 'the card with a live session links to it');
  assert.equal((html.match(/Chat with Claude about this/g) || []).length, 1, 'BRO-9074: the card without one gets a new Claude chat');
  assert.ok(html.includes(`href="${SESSION}"`));
});

test('a compact (older) card keeps the session link too', () => {
  const old = card('BRO-12', withSession, '2026-10-01T00:00:00Z');
  const section = buildDecisionsSection([old], { now: NOW, secret: '' });
  const html = renderNamedDigestBlock('Decisions waiting on you', section, { actionCards: true, compactOld: true });
  assert.match(html, /see the card/, 'compact shape is in use');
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
  assert.doesNotMatch(html, /Talk to Claude about this/);
  assert.match(html, /href="https:\/\/claude\.ai\/code\/new\?repo=thomaspryor\/Broadwayscore&amp;q=[^"]*BRO-14/, 'BRO-9074: falls back to a new chat');
});

test('an item with a session but no card URL and no answer buttons still shows the link', () => {
  const html = renderNamedDigestBlock('Decisions waiting on you', {
    bannerText: '1', items: [{ title: 'Q?', sessionUrl: SESSION }],
  }, { actionCards: true });
  assert.ok(html.includes(`href="${SESSION}"`));
});

test('session choice: only the comment carrying the DECISION NEEDED block and a session marker counts (BRO-8931)', () => {
  const A = 'https://claude.ai/code/session_AAAA';
  const B = 'https://claude.ai/code/session_BBBB';
  const asked = { body: `<!-- session: ${A} -->\nDECISION NEEDED: Keep the rule?`, createdAt: '2026-12-05T00:00:00Z' };
  const laterWorker = { body: `Claimed by ${B}`, createdAt: '2026-12-06T00:00:00Z' };
  const opts = { now: NOW };
  assert.equal(askingSessionUrlOfIssue(card('BRO-20', [laterWorker, asked]), opts), A, 'asking comment beats a later worker claim, whatever the order Linear returned');
  assert.equal(askingSessionUrlOfIssue(card('BRO-21', [{ body: `Claimed by ${A}`, createdAt: '2026-12-05T00:00:00Z' }]), opts), null, 'a bare Claimed-by is a worker run, no link');
});

test('batch and robot comments never supply the link, even when they contain a session URL', () => {
  const batch = [
    { body: `Emailed the owner about this. Claimed by ${SESSION}`, createdAt: '2026-12-02T00:00:00Z' },
    { body: `<!-- decision-email --> Claimed by ${SESSION}`, createdAt: '2026-12-03T00:00:00Z' },
    { body: `Dispatched\nClaimed by ${SESSION}`, createdAt: '2026-12-04T00:00:00Z' },
  ];
  assert.equal(askingSessionUrlOfIssue(card('BRO-22', batch)), null);
});

test('a malformed comments shape yields no link instead of throwing', () => {
  assert.equal(askingSessionUrlOfIssue({ comments: { nodes: [null, { body: 42 }, { body: null }] } }), null);
  assert.equal(askingSessionUrlOfIssue({ comments: 'nope' }), null);
});

test('rows with no comments still build', () => {
  const issue = { ...card('BRO-23', []), labels: { nodes: [{ name: 'awaiting-owner' }] } };
  delete issue.comments;
  assert.equal(buildAwaitingOwnerRows([issue], { now: NOW, secret: '' })[0].sessionUrl, null);
});

test('link text tells the owner how a chat answer is saved', () => {
  const html = renderNamedDigestBlock('Decisions waiting on you', { bannerText: '1', items: [{ title: 'Q?', sessionUrl: SESSION }] }, { actionCards: true });
  assert.match(html, /record my answer/);
  assert.doesNotMatch(html, /\u2014|&mdash;/);
});

// BRO-9074 class guard: the owner must never get a decision whose only button is Linear.
const { newChatUrl, isChatUrl, chatUrlFor, chatPrompt } = require('./owner-decision-session-link.js');
test('BRO-9074: every decision card, old or new, offers a Claude chat as its button, and Linear is never the button', () => {
  const NOW2 = new Date('2026-12-09T12:00:00Z');
  const cards = ['BRO-6710', 'BRO-5404', 'BRO-5405'].map((id) => card(id, [], '2026-10-20T00:00:00Z'));
  const section = buildDecisionsSection(cards, { now: NOW2, secret: '' });
  for (const opts of [{ compactOld: true }, { compactOld: false }, { maxFull: 0 }]) {
    const html = renderNamedDigestBlock('Decisions waiting on you', section, { actionCards: true, ...opts });
    for (const id of ['BRO-6710', 'BRO-5404', 'BRO-5405']) {
      assert.match(html, new RegExp(`href="https://claude\\.ai/code/new\\?repo=thomaspryor/Broadwayscore&amp;q=[^"]*${id}`), `${id} has a Claude chat (${JSON.stringify(opts)})`);
    }
    // No Linear URL is styled as a filled button.
    const buttons = [...html.matchAll(/<a href="([^"]+)" style="display:inline-block[^"]*background-color:#1d4ed8/g)].map((m) => m[1]);
    assert.ok(buttons.length >= 3, 'buttons rendered');
    for (const b of buttons) assert.doesNotMatch(b, /linear\.app/, `Linear is a button: ${b}`);
  }
});

test('BRO-9074: new-chat links are strict, encoded, and only for real card ids', () => {
  const u = newChatUrl('BRO-6710', 'UK regional: "lift" <b>shows</b> & more');
  assert.ok(isChatUrl(u));
  assert.doesNotMatch(u, /[<>" ]/);
  assert.equal(newChatUrl('BRO-6710; drop', 'x'), null);
  assert.equal(newChatUrl('', 'x'), null);
  assert.equal(isChatUrl('https://claude.ai/code/new?repo=evil/repo&q=hi'), false);
  assert.equal(isChatUrl('https://claude.ai/code/new?repo=thomaspryor/Broadwayscore&q=a"b'), false);
  assert.ok(u.length < 2000, 'fits a phone link');
  assert.match(decodeURIComponent(u.split('&q=')[1]), /record-owner-answer\.js/);
  assert.equal(chatUrlFor({ sessionUrl: SESSION, identifier: 'BRO-1' }), SESSION, 'a live session wins');
  assert.match(chatUrlFor({ title: 'BRO-77: approve the thing' }), /BRO-77/, 'id from a "BRO-N: title" row');
  assert.match(chatPrompt('BRO-1', 'DECISION NEEDED: Keep it?'), /\("Keep it\?"\)/);
});

test('BRO-9074: a title cut through an emoji or holding a lone surrogate still builds a link (never throws)', () => {
  const emojiTitle = 'x'.repeat(199) + '\u{1F3AD}tail';
  const u1 = newChatUrl('BRO-5', emojiTitle);
  assert.ok(isChatUrl(u1));
  const u2 = newChatUrl('BRO-6', 'bad \uD800 surrogate');
  assert.ok(isChatUrl(u2), 'falls back to the title-less prompt');
  assert.match(decodeURIComponent(u2.split('&q=')[1]), /BRO-6/);
});

test('BRO-9074: a compact row whose link is a signed action (not Linear) keeps it as the Open button', () => {
  const html = renderNamedDigestBlock('Decisions waiting on you', {
    bannerText: '1', items: [{ title: 'Renew login', identifier: 'BRO-7', url: 'https://broadwayscorecard.com/api/admin/x?s=1', ageDays: 9 }],
  }, { actionCards: true, compactOld: true });
  assert.match(html, /href="https:\/\/broadwayscorecard\.com\/api\/admin\/x\?s=1" style="display:inline-block/);
});

// BRO-9074: decisions past the row cap (maxItems) used to vanish into "+N more waiting" with no link.
test('BRO-9074: decisions past the row cap get one Claude chat that names them', () => {
  const items = Array.from({ length: 7 }, (_, i) => ({ title: `BRO-${700 + i}: Pick ${i}`, url: `https://linear.app/x/issue/BRO-${700 + i}`, ageDays: 9 }));
  const html = renderNamedDigestBlock('Decisions waiting on you', { bannerText: '7', items, moreCount: 2 }, { actionCards: true, compactOld: true, maxItems: 3 });
  const m = html.match(/\+6 more waiting · <a href="(https:\/\/claude\.ai\/code\/new\?repo=thomaspryor\/Broadwayscore&amp;q=[^"]+)"[^>]*>Chat with Claude about these</);
  assert.ok(m, 'the more line carries a chat link');
  const prompt = decodeURIComponent(m[1].split('q=')[1]);
  for (let i = 3; i < 7; i += 1) assert.ok(prompt.includes(`BRO-${700 + i}`), `cut BRO-${700 + i} is named`);
  assert.ok(!/Start with these:[^.]*BRO-700/.test(prompt), 'shown cards are not in the start list');
  assert.match(prompt, /The email already showed BRO-700, BRO-701, BRO-702, so skip those\./);
  assert.match(prompt, /Start with these: BRO-703, BRO-704, BRO-705, BRO-706\./, 'the folded cards come first');
  assert.match(prompt, /any other Linear card still waiting on my decision that the email did not show/, 'it also finds ones the email never held');
  const tabsOnly = renderNamedDigestBlock('Decisions', { bannerText: '3', items: [{ title: 'tab a' }, { title: 'tab b' }, { title: 'tab c' }] }, { actionCards: true, maxItems: 1 });
  assert.match(tabsOnly, /\+2 more waiting<\/div>/, 'folded items with no card get no chat link that would promise to find them');
});

test('BRO-9074: a non-action block keeps its plain "+N more" count with no link', () => {
  const items = Array.from({ length: 4 }, (_, i) => ({ title: `BRO-${800 + i}: x` }));
  const html = renderNamedDigestBlock('Info', { bannerText: '4', items }, { maxItems: 2 });
  assert.match(html, /\+2 more waiting<\/div>/);
  assert.doesNotMatch(html, /about these/);
});

// BRO-9074 (real-data dry run): the producer caps items itself and keeps only cardUrls for the rest,
// so the more chat must name the folded cards from cardUrls, not fall back to "find them".
test('BRO-9074: cards folded upstream (moreCount + cardUrls) are named in the more chat', () => {
  const url = (n) => `https://linear.app/bsc/issue/BRO-${n}/some-title`;
  const items = [{ identifier: 'BRO-900', title: 'Pick a', cardUrl: url(900), url: 'https://claude.ai/code/new?q=x' }, { identifier: 'BRO-901', title: 'Pick b', cardUrl: url(901) }];
  const html = renderNamedDigestBlock('Decisions waiting on you', { bannerText: '5', items, moreCount: 3, cardUrls: [900, 901, 902, 903, 904].map(url) }, { actionCards: true });
  const m = html.match(/\+3 more waiting · <a href="([^"]+)"[^>]*>Chat with Claude about these</);
  assert.ok(m, 'the more line carries a chat link');
  const prompt = decodeURIComponent(m[1].replace(/&amp;/g, '&').split('q=')[1]);
  assert.match(prompt, /Start with these: BRO-902, BRO-903, BRO-904\./);
  assert.ok(!/Start with these:[^.]*BRO-90[01]\b/.test(prompt), 'shown cards are not in the start list');
  assert.match(prompt, /The email already showed BRO-900, BRO-901, so skip those\./);
});

// BRO-9074 (review): Mac tabs fold into the merged moreCount; with every Linear card shown,
// the more line must not get a chat that promises Linear cards that are not there.
test('BRO-9074: overflow from Mac tabs only (all cards shown) gets no chat link', () => {
  const url = (n) => `https://linear.app/bsc/issue/BRO-${n}/t`;
  const items = [{ identifier: 'BRO-910', title: 'a', cardUrl: url(910) }, { title: 'mac tab' }];
  const html = renderNamedDigestBlock('Decisions waiting on you', { bannerText: '4', items, moreCount: 2, cardUrls: [url(910)] }, { actionCards: true });
  assert.match(html, /\+2 more waiting<\/div>/);
  assert.doesNotMatch(html, /about these/);
});

// BRO-9074 (Codex review): a BRO- mention in a shown Mac tab's title must not hide that folded card,
// and the chat is told which cards the email already showed.
test('BRO-9074: a title mention is not identity; shown cards are listed to skip', () => {
  const url = (n) => `https://linear.app/bsc/issue/BRO-${n}/t`;
  const items = [{ identifier: 'BRO-930', title: 'a', cardUrl: url(930) }, { title: 'Mac tab: follow-up on BRO-931', url: 'https://claude.ai/code/session_x' }];
  const html = renderNamedDigestBlock('Decisions waiting on you', { bannerText: '3', items, moreCount: 1, cardUrls: [url(930), url(931)] }, { actionCards: true });
  const m = html.match(/\+1 more waiting · <a href="([^"]+)"[^>]*>Chat with Claude about these</);
  assert.ok(m, 'folded BRO-931 still gets the chat');
  const prompt = decodeURIComponent(m[1].replace(/&amp;/g, '&').split('q=')[1]);
  assert.match(prompt, /Start with these: BRO-931\./);
  assert.match(prompt, /The email already showed BRO-930, so skip those\./);
});
