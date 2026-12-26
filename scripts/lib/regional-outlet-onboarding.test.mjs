// BRO-9306: the local review sites regional SERP discovery skipped were never registered (SF hub 3 of 53 scored).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const R = require('./regional-outlet-onboarding.js');

const cityOf = (id) => ({ 'sf-a': 'san-francisco-ca', 'sf-b': 'san-francisco-ca', 'bos-a': 'boston-ma' }[id] || null);
// Real shape: an array of per-show rows carrying showId (an id-keyed object is also accepted).
const audit = (rows) => ({ shows: rows.map(([id, ...urls]) => ({ showId: id, newOutletCandidates: urls.map((u) => ({ url: u, domain: new URL(u).hostname, title: 't' })) })) });
const NOW = '2026-12-14T00:00:00.000Z';
const reg = { outlets: { kqed: { domain: 'kqed.org', tier: 3 } } };

test('a site seen on two hub shows across runs becomes due; registered, social and one-show sites do not', () => {
  let l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://www.pacificsun.com/r1', 'https://kqed.org/x', 'https://facebook.com/p']]), cityOf, NOW);
  assert.deepEqual(R.domainsToVote(l, R.registeredDomains(reg), new Date(NOW)), []);
  l = R.foldAudit(l, audit([['sf-b', 'https://pacificsun.com/r2', 'https://facebook.com/q'], ['not-a-hub-show', 'https://lonely.blog/x']]), cityOf, NOW);
  assert.deepEqual(R.domainsToVote(l, R.registeredDomains(reg), new Date(NOW)), ['pacificsun.com']);
  assert.equal(l.domains['lonely.blog'], undefined, 'shows off the US hubs are ignored');
  assert.equal(l.domains['pacificsun.com'].urls.length, 2);
});

test('only a unanimous outlet vote from 2+ models registers; unanimous no rejects; anything else splits', () => {
  assert.equal(R.tally([{ verdict: 'outlet' }, { verdict: 'outlet' }, { verdict: null }]), 'registered');
  assert.equal(R.tally([{ verdict: 'outlet' }, { verdict: 'not_outlet' }, { verdict: 'outlet' }]), 'split');
  assert.equal(R.tally([{ verdict: 'not_outlet' }, { verdict: 'not_outlet' }]), 'not_outlet');
  assert.equal(R.tally([{ verdict: 'outlet' }, { verdict: null }]), 'no_quorum');
  assert.equal(R.parseVerdict('sure {"verdict":"outlet","why":"alt weekly"}'), 'outlet');
  assert.equal(R.parseVerdict('{"verdict":"maybe"}'), null);
});

test('decisions are remembered: rejected for 90 days, split for 30, registered for good', () => {
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://x.org/1'], ['sf-b', 'https://x.org/2']]), cityOf, NOW);
  const due = (dec, at) => { l.domains['x.org'].decision = { result: dec, at }; return R.domainsToVote(l, new Set(), new Date(NOW)); };
  assert.deepEqual(due('not_outlet', '2026-11-01T00:00:00Z'), []);
  assert.deepEqual(due('not_outlet', '2026-08-01T00:00:00Z'), ['x.org']);
  assert.deepEqual(due('split', '2026-12-01T00:00:00Z'), []);
  assert.deepEqual(due('split', '2026-11-01T00:00:00Z'), ['x.org']);
  assert.deepEqual(due('registered', '2020-01-01T00:00:00Z'), []);
});

test('a new entry is tier 4, resolvable by its domain, and takes the region of most of its shows', () => {
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://www.northbaystageandscreen.com/1'], ['sf-b', 'https://northbaystageandscreen.com/2'], ['bos-a', 'https://northbaystageandscreen.com/3']]), cityOf, NOW);
  const { id, entry } = R.buildEntry('northbaystageandscreen.com', l.domains['northbaystageandscreen.com'], { outlets: { northbaystageandscreen: {} } });
  assert.equal(id, 'northbaystageandscreen-2');
  assert.equal(entry.tier, 4);
  assert.equal(entry.region, 'san-francisco');
  assert.equal(entry.domain, 'northbaystageandscreen.com');
});

test('every hub region an auto-onboarded outlet can get passes the registry field check (San Diego gets none)', () => {
  const { outletFieldShapeErrors } = require('./outlet-registry-field-shape.js');
  for (const city of Object.keys(R.REGION_BY_CITY)) {
    const ids = ['sd-a', 'sd-b'];
    const l = R.foldAudit({ domains: {} }, audit(ids.map((id) => [id, `https://${city}.example.org/${id}`])), () => city, NOW);
    const { id, entry } = R.buildEntry(`${city}.example.org`, l.domains['example.org'], { outlets: {} }, 'Example');
    assert.deepEqual(outletFieldShapeErrors(id, entry), [], city);
  }
  const l = R.foldAudit({ domains: {} }, audit([['sd-a', 'https://sdstory.org/1']]), () => 'san-diego-ca', NOW);
  assert.equal(R.buildEntry('sdstory.org', l.domains['sdstory.org'], { outlets: {} }).entry.region, undefined);
});

test('subdomains fold under their site; the name comes from the pages, never a bare host label', () => {
  assert.equal(R.normDomain('https://secure.thefreight.org/tickets'), 'thefreight.org');
  assert.equal(R.normDomain('www.pacificsun.com'), 'pacificsun.com');
  assert.equal(R.normDomain('critic.substack.com'), 'critic.substack.com');
  assert.equal(R.siteNameFrom([{ title: 'Review: A | Pacific Sun' }, { title: 'B review | Pacific Sun' }]), 'Pacific Sun');
  assert.equal(R.siteNameFrom([{ title: 'Review: A', siteName: 'KPFA' }]), 'KPFA');
  assert.equal(R.siteNameFrom([{ title: 'A | One' }, { title: 'B | Two' }]), null);
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://www.pacificsun.com/r1']]), cityOf, NOW);
  const { id, entry } = R.buildEntry('pacificsun.com', l.domains['pacificsun.com'], { outlets: {} }, null);
  assert.equal(R.registerEntry({ outlets: {}, _aliasIndex: {} }, id, entry, NOW).ok, false, 'no name from pages or models: never invent one from the URL');
  assert.equal(R.majorityName(['KPFA', null, 'KPFA 94.1', 'KPFA']), 'KPFA');
  assert.equal(R.parseName('{"verdict":"outlet","name":"Pacific Sun","why":"x"}'), 'Pacific Sun');
});

test('the vote prompt carries both sample pages', () => {
  const p = R.buildPrompt('x.org', [{ url: 'https://x.org/1', text: 'one' }, { url: 'https://x.org/2', text: 'two' }]);
  assert.match(p, /Sample page 1 URL: https:\/\/x\.org\/1/);
  assert.match(p, /Sample page 2 URL: https:\/\/x\.org\/2/);
});

test('a site split evenly across hubs gets no region', () => {
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://nat.org/1'], ['bos-a', 'https://nat.org/2']]), cityOf, NOW);
  assert.equal(R.buildEntry('nat.org', l.domains['nat.org'], { outlets: {} }, 'Nat').entry.region, undefined);
});

test('registering refuses a name or domain another outlet owns, and indexes the new aliases', () => {
  // A small fixture shaped like data/outlet-registry.json (tests never read live data, BRO-8107).
  const realReg = () => ({
    _meta: { lastUpdated: '2026-01-01T00:00:00.000Z' },
    outlets: {
      variety: { displayName: 'Variety', tier: 1, aliases: ['variety', 'variety magazine'], domain: 'variety.com' },
      'pacific-sun': { displayName: 'Pacific Sun', tier: 3, aliases: ['pacificsun', 'pacific sun'], domain: 'pacificsun.com' },
    },
    _aliasIndex: { variety: 'variety', 'variety magazine': 'variety' },
  });
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://fakevariety.net/1'], ['sf-b', 'https://fakevariety.net/2']]), cityOf, NOW);
  let reg = realReg();
  const hijack = R.buildEntry('fakevariety.net', l.domains['fakevariety.net'], reg, 'Variety');
  assert.equal(R.registerEntry(reg, hijack.id, hijack.entry, NOW).ok, false, 'a page calling itself Variety must not take that name');
  assert.equal(reg.outlets[hijack.id], undefined);
  reg = realReg();
  const own = R.buildEntry('pacificsun.com', l.domains['fakevariety.net'], reg, 'Some Other Name');
  assert.equal(R.registerEntry(reg, own.id, own.entry, NOW).ok, false, 'a registered domain is refused');
  reg = realReg();
  const ok = R.buildEntry('zzq-new-critic.org', l.domains['fakevariety.net'], reg, 'Zzq New Critic');
  assert.deepEqual(R.registerEntry(reg, ok.id, ok.entry, NOW), { ok: true });
  assert.equal(reg._aliasIndex['zzq new critic'], ok.id);
  assert.equal(reg._meta.lastUpdated, NOW);
});

test('a URL from a not-yet-sampled show is kept past the per-site cap, so two shows can always be sampled', () => {
  const many = Array.from({ length: 14 }, (_, i) => `https://busy.org/${i}`);
  let l = R.foldAudit({ domains: {} }, audit([['sf-a', ...many]]), cityOf, NOW);
  l = R.foldAudit(l, audit([['sf-b', 'https://busy.org/other']]), cityOf, NOW);
  assert.ok(l.domains['busy.org'].urls.some((u) => u.showId === 'sf-b'));
});

test('one page folded under two shows is one sighting, not two', () => {
  const l = R.foldAudit({ domains: {} }, audit([['sf-a', 'https://kpfa.org/ep1'], ['bos-a', 'https://kpfa.org/ep1']]), cityOf, NOW);
  assert.deepEqual(R.domainsToVote(l, new Set(), new Date(NOW)), []);
});

test('malformed or partial model replies never yield a verdict or a name', () => {
  for (const bad of ['', 'not json at all', '{"verdict":"outlet"', '{"name": 7, "verdict": "maybe"}', null]) {
    assert.equal(R.parseName(bad), null);
    assert.equal(R.parseVerdict(bad), null);
  }
  assert.equal(R.parseName('{"verdict":"outlet"}'), null, 'missing name');
  assert.equal(R.parseName('{"verdict":"outlet","name":"x"}'), null, 'one-letter name');
  assert.equal(R.majorityName([null, null]), null);
});
