/**
 * /api/og must return a real image for every type it serves. Satori throws
 * mid-stream on some layout mistakes (e.g. two text nodes in one <div>), and
 * the route then answers 200 with an EMPTY body — every shared-list preview
 * was blank in production that way until 2026-10-02 (BRO-4481). A status
 * check can't see it; the body size can.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { NextRequest } from 'next/server';

// tsconfig's "jsx": "preserve" leaves tsx on the classic transform, so the
// route's JSX compiles to React.createElement with no React import in scope.
(globalThis as { React?: typeof React }).React = React;
const routeP = import('../../src/app/api/og/route');
const badgeP = import('../../src/app/api/newsletter-badge/route');

const CASES: Record<string, string> = {
  list: 'type=list&title=My%20List&count=5&creator=Tom&ranked=1',
  'list without creator': 'type=list&title=My%20List&count=1&creator=&ranked=0',
  show: 'type=show&title=Wicked&score=80&reviews=40&theater=Gershwin',
  browse: 'type=browse&title=Best%20Musicals&subtitle=Top%20rated',
  home: 'type=home',
  default: 'type=unknown',
};

for (const [name, qs] of Object.entries(CASES)) {
  test(`/api/og ${name} renders a non-empty PNG`, async () => {
    const { GET } = await routeP;
    const res = await GET(new NextRequest(`https://broadwayscorecard.com/api/og?${qs}`));
    assert.equal(res.status, 200);
    const body = new Uint8Array(await res.arrayBuffer());
    assert.ok(body.length > 1000, `${name}: body is ${body.length} bytes`);
    // PNG signature
    assert.deepEqual(Array.from(body.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  });
}

// The newsletter score/rank badge is the other @vercel/og route with no
// network dependency; same empty-200 failure mode.
for (const [name, qs] of Object.entries({
  'badge score': 'score=82',
  'badge rank': 'kind=rank&tier=gold&pos=3',
  // Award medals (BRO-9682): gradient medal, translucent tier, dashed ring,
  // pre-ceremony outline, and the zero-score dash.
  'award decorated': 'kind=award&tier=decorated&score=75',
  'award sweeper': 'kind=award&tier=sweeper&score=92',
  'award in-the-hunt': 'kind=award&tier=in-the-hunt&score=50',
  'award eligible zero': 'kind=award&tier=eligible&score=0',
  'award pre-ceremony': 'kind=award&tier=decorated&score=75&pre=1',
})) {
  test(`/api/newsletter-badge ${name} renders a non-empty PNG`, async () => {
    const { GET } = await badgeP;
    const res = await GET(new NextRequest(`https://broadwayscorecard.com/api/newsletter-badge?${qs}`));
    assert.equal(res.status, 200);
    const body = new Uint8Array(await res.arrayBuffer());
    assert.ok(body.length > 200, `${name}: body is ${body.length} bytes`);
    assert.deepEqual(Array.from(body.slice(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  });
}

// BRO-9682: only the route's own pixel version may be cached; a badge URL
// built by newer/older newsletter code is served uncached.
test('/api/newsletter-badge never caches a version newer than it renders', async () => {
  const { GET } = await badgeP;
  const { BADGE_RENDER_VERSION } = await import('../../src/lib/newsletter-badge-version');
  const own = await GET(new NextRequest(`https://broadwayscorecard.com/api/newsletter-badge?kind=award&tier=decorated&score=75&v=${BADGE_RENDER_VERSION}`));
  // next/og sets the year-long immutable header on Vercel (max-age=0 under test); only check it isn't forced off.
  assert.notEqual(own.headers.get('cache-control'), 'no-store');
  const other = await GET(new NextRequest(`https://broadwayscorecard.com/api/newsletter-badge?kind=award&tier=decorated&score=75&v=${Number(BADGE_RENDER_VERSION) + 1}`));
  assert.equal(other.headers.get('cache-control'), 'no-store');
  assert.equal(other.headers.get('content-type'), 'image/png');
  assert.ok((await other.arrayBuffer()).byteLength > 200);
  // Unversioned and older URLs keep the normal cache (email-components.js omits v).
  for (const qs of ['kind=award&tier=decorated&score=75', `kind=award&tier=decorated&score=75&v=${Number(BADGE_RENDER_VERSION) - 1}`]) {
    const r = await GET(new NextRequest(`https://broadwayscorecard.com/api/newsletter-badge?${qs}`));
    assert.notEqual(r.headers.get('cache-control'), 'no-store', qs);
  }
});
