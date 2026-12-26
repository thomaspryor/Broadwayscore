// BRO-8680: a lane section page or feed that moved is flagged before the night (the Chicago Tribune case).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { sameAddress, classifyProbe, probeLaneSources } = require('../../scripts/lib/opening-night-lane/lane-source-probe.js');

test('the Tribune move is flagged; trailing-slash and www redirects are not', () => {
  const tribune = classifyProbe('https://www.chicagotribune.com/entertainment/theater/', { status: 301, location: '/things-to-do/theater/' });
  assert.equal(tribune.ok, false);
  assert.equal(tribune.movedTo, 'https://www.chicagotribune.com/things-to-do/theater/');
  assert.equal(classifyProbe('https://deadline.com/feed', { status: 301, location: 'https://deadline.com/feed/' }).ok, true);
  assert.equal(classifyProbe('https://nypost.com/x/', { status: 302, location: 'https://www.nypost.com/x' }).ok, true);
  assert.equal(sameAddress('https://a.com/x/', 'https://b.com/x/'), false);
  assert.equal(classifyProbe('https://a.com/f', { status: 404 }).kind, 'gone');
  assert.equal(classifyProbe('https://a.com/f', { status: 403 }).ok, true);
  assert.equal(classifyProbe('https://a.com/f', { error: 'ETIMEDOUT' }).kind, 'error');
});

test('probeLaneSources reads every section page and feed of a Broadway show once, without following redirects', async () => {
  const seen = [];
  const fetchImpl = async (url, opts) => {
    seen.push(url);
    assert.equal(opts.redirect, 'manual');
    const moved = url === 'https://www.chicagotribune.com/things-to-do/theater/';
    return { status: moved ? 301 : 200, headers: { get: () => (moved ? '/somewhere-else/' : null) } };
  };
  const out = await probeLaneSources({ id: 'x-2026', title: 'X', category: 'broadway', market: 'broadway' }, { fetchImpl });
  assert.equal(new Set(seen).size, seen.length);
  assert.ok(seen.length >= 20, `only ${seen.length} sources`);
  const bad = out.filter((x) => !x.ok);
  assert.deepEqual(bad.map((x) => x.url), ['https://www.chicagotribune.com/things-to-do/theater/']);
});

test('a consent wall, a cross-host hop or a missing Location is a warning, not a move; chain-read feeds may redirect', () => {
  assert.equal(classifyProbe('https://www.nytimes.com/section/theater', { status: 302, location: '/consent?next=x' }).kind, 'redirect-unknown');
  assert.equal(classifyProbe('https://a.com/theater/', { status: 302, location: 'https://login.b.com/' }).kind, 'redirect-unknown');
  assert.equal(classifyProbe('https://a.com/theater/', { status: 301 }).kind, 'redirect-unknown');
  assert.equal(classifyProbe('https://a.com/feed', { status: 301, location: '/rss/all', strict: false }).ok, true);
  assert.equal(classifyProbe('https://a.com/r.asp?src=1', { status: 301, location: '/r.asp' }).kind, 'moved');
  assert.equal(classifyProbe('https://a.com/feed/', { status: 301, location: '/feed?utm=x' }).ok, true);
});

test('a real move whose path merely contains a wall word still fails', () => {
  assert.equal(classifyProbe('https://a.com/theater/', { status: 301, location: '/georgia/theater/' }).kind, 'moved');
  assert.equal(classifyProbe('https://a.com/theater/', { status: 301, location: '/arts/privacy-plays/' }).kind, 'moved');
  assert.equal(classifyProbe('https://a.com/theater/', { status: 302, location: '/geo/block?x=1' }).kind, 'redirect-unknown');
});

test('a page that walls our UA is asked again as a plain client, so a move behind the wall is still found', async () => {
  const vulture = 'https://www.vulture.com/theater/';
  const guardian = 'https://www.theguardian.com/stage';
  const fetchImpl = async (url, opts) => {
    const bot = opts.headers['User-Agent'].startsWith('BroadwayScorecard');
    if (url === vulture) return { status: bot ? 403 : 301, headers: { get: () => (bot ? null : '/culture/theater-moved/') } };
    if (url === guardian) return { status: bot ? 403 : 200, headers: { get: () => null } };
    return { status: 200, headers: { get: () => null } };
  };
  const out = await probeLaneSources({ id: 'x-2026', title: 'X', category: 'broadway', market: 'broadway' }, { fetchImpl });
  const v = out.find((x) => x.url === vulture);
  assert.equal(v.ok, false); assert.equal(v.kind, 'moved'); assert.equal(v.blockedFirst, 403);
  const g = out.find((x) => x.url === guardian);
  assert.equal(g.ok, true); assert.equal(g.blocked, true); assert.equal(g.recheck, 200);
});
