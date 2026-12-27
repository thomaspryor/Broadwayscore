// BRO-9850: a gap on a site nobody registered is ingested under a provisional outlet instead of
// waiting for a person. Real functions and the real registry throughout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { planGapIngests } = require('../../scripts/lib/coverage-adversarial-probe.js');
const { autoIngestGaps } = require('../../scripts/coverage-adversarial-probe.js');
const { ingestOutletForUrl, PROVISIONAL_CALLER } = require('../../scripts/lib/ingest-url-outlet.js');
const { provisionalOutletForUrl } = require('../../scripts/lib/outlet-canonicalize.js');
const { resolveOutletFromUrl } = require('../../scripts/lib/review-normalization.js');
const { deriveOutletDisplayName, decideOutletAutoRegistration, STAGE_REASONS } = require('../../scripts/lib/outlet-auto-register.js');

const NEW_SITE = 'https://www.zzqstagepost.com.au/reviews/the-show';
const caller = PROVISIONAL_CALLER;
// Fixtures for the two live inputs, which a bot commit can change under a test.
const none = { stagedHosts: new Map(), reviewTextsDir: path.join(os.tmpdir(), 'bro9850-no-such-dir') };
const gapRow = (showId, ...urls) => ({ showId, candidates: urls.map((url) => ({ url, state: 'gap' })) });
const plan = (...urls) => planGapIngests([gapRow('s', ...urls)], { ...none, outletOf: resolveOutletFromUrl })[0];

test('the probe sends an unregistered site and ingest files it under the id other lanes mint', () => {
  assert.equal(resolveOutletFromUrl(NEW_SITE), null);
  const sent = [];
  const { record } = autoIngestGaps([gapRow('s', NEW_SITE)], {
    ...none, check: () => ({ ok: true }), send: (i) => sent.push(i), leaseOf: () => null, log: () => {},
  });
  assert.deepEqual(record.unknownOutlet, []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].urls, NEW_SITE);
  // The caller the probe really dispatches with is the one ingest accepts.
  const outlet = ingestOutletForUrl(sent[0].urls, { ...none, caller: sent[0].caller });
  assert.deepEqual(outlet, { outletId: 'zzqstagepost', displayName: 'zzqstagepost', provisional: true });
});

test('only the probe mints: a hand dispatch, another caller and --default-outlet keep the skip', () => {
  for (const opts of [{}, { caller: null }, { caller: 'tic-daily' }, { caller, defaultOutlet: 'variety' }]) {
    assert.equal(ingestOutletForUrl(NEW_SITE, { ...none, ...opts }), null, JSON.stringify(opts));
  }
  assert.equal(ingestOutletForUrl('https://variety.com/2026/legit/reviews/x').outletId, 'variety');
});

test('a site that does not name one new outlet stays for a person, in the plan and at ingest', () => {
  for (const url of [
    'https://uk.style.yahoo.com/a-review/x', // reprint portals
    'https://msnbctv.news/a/review',
    'https://www.hackneygazette.co.uk/news/26839775.a-review/', // sister newspaper copy
    'https://online.wsj.com/article/AP0123456789abcdef0123456789abcdef.html', // AP wire copy
    'https://www.zzqstagepost.com/article/AP0123456789abcdef0123456789abcdef.html',
    'https://www.timeout.com/chicago/theater/a-review', // edition with no outlet
    'https://vulturehound.co.uk/2020/a-review', // would normalize to vulture (T1)
    'https://open.substack.com/pub/zzqstagepost/p/a-review', // shared link host
    'https://substack.com/p/a-review',
    'https://www.facebook.com/a-review',
    'http://192.0.2.10/a-review', 'http://[2001:db8::1]/a-review', 'http://localhost/a-review',
    'https://shakespeareaustralia.com.au/productions/the-wind-in-the-willows-kew', // the company's own listing
    'ftp://zzqstagepost.com/a', 'not a url',
  ]) {
    assert.equal(ingestOutletForUrl(url, { ...none, caller }), null, url);
    assert.deepEqual(plan(url), { showId: 's', urls: [], unresolved: [url] }, url);
  }
});

test('a Wayback snapshot is judged by the article it holds', () => {
  const snap = (u) => `https://web.archive.org/web/20260101000000/${u}`;
  assert.equal(provisionalOutletForUrl(snap(NEW_SITE), none).outletId, 'zzqstagepost');
  assert.equal(provisionalOutletForUrl(snap('https://uk.style.yahoo.com/a'), none), null);
});

test('two sites never share one provisional id', () => {
  const other = 'https://zzqstagepost.org/other';
  assert.deepEqual(plan(NEW_SITE, other), { showId: 's', urls: [NEW_SITE], unresolved: [other] });
  // A URL sent by an earlier run holds the id, whatever order the report lists shows in.
  const inFlight = { showId: 'z', candidates: [{ url: other, state: 'gap', ingestDispatchedAt: '2026-12-01T00:00:00Z' }] };
  assert.deepEqual(planGapIngests([gapRow('s', NEW_SITE), inFlight], { ...none, outletOf: resolveOutletFromUrl }),
    [{ showId: 's', urls: [], unresolved: [NEW_SITE] }]);
  // The rebuild's staging list holds it.
  assert.equal(provisionalOutletForUrl(NEW_SITE, { stagedHosts: new Map([['zzqstagepost', 'zzqstagepost.org']]) }), null);
  assert.ok(provisionalOutletForUrl(NEW_SITE, { stagedHosts: new Map([['zzqstagepost', 'zzqstagepost.com.au']]) }));
  // A review file on disk holds it, before any rebuild.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bro9850-'));
  try {
    fs.mkdirSync(path.join(dir, 'show'));
    const write = (url) => fs.writeFileSync(path.join(dir, 'show', 'zzqstagepost--unknown.json'), JSON.stringify({ url }));
    write(other);
    assert.equal(ingestOutletForUrl(NEW_SITE, { ...none, caller, reviewTextsDir: dir }), null);
    // The probe looks in the same place, so it never sends (and stamps) a URL ingest would refuse.
    const { record, rows } = autoIngestGaps([gapRow('s', NEW_SITE)], {
      ...none, reviewTextsDir: dir, check: () => ({ ok: true }), send: () => assert.fail('must not send'), leaseOf: () => null, log: () => {},
    });
    assert.deepEqual(record.unknownOutlet, [NEW_SITE]);
    assert.equal(rows[0].candidates[0].ingestDispatchedAt, undefined);
    write('https://zzqstagepost.com.au/earlier');
    assert.equal(ingestOutletForUrl(NEW_SITE, { ...none, caller, reviewTextsDir: dir }).outletId, 'zzqstagepost');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('the rebuild parks the provisional outlet until its real name is found, then registers it', () => {
  const { outletId, displayName, host } = provisionalOutletForUrl(NEW_SITE, none);
  const decide = (siteNames) => {
    const name = deriveOutletDisplayName({ outletId, reviewOutletNames: [displayName], siteNames, domain: host });
    return { name: name.displayName, ...decideOutletAutoRegistration({ outletId, domainHint: host, displayNameInferred: name.inferred }) };
  };
  assert.deepEqual([decide([]).action, decide([]).reason], ['stage', STAGE_REASONS.NAME_UNRESOLVED]);
  assert.deepEqual(decide(['ZZQ Stage Post']), { name: 'ZZQ Stage Post', action: 'register', domain: host });
});

test('shared hosting sites and URLs the writer would refuse are left for a person', () => {
  const { provisionalOutletForUrl: mint } = createRequire(import.meta.url)('../../scripts/lib/outlet-canonicalize.js');
  for (const url of ['https://zzqbob.weebly.com/blog/a-review', 'https://zzqbob.typepad.com/blog/a-review', 'https://www.zzqbob.com/theatre/tickets']) {
    assert.equal(mint(url, { stagedHosts: new Map() }), null, url);
  }
});
