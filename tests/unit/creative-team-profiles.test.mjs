import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const unregister = require('tsx/cjs/api').register();
after(unregister);
const { buildNameSlugRedirects } = require('../../scripts/lib/name-slug-redirects');
const { resolvePathRedirect } = require('../../src/lib/slug-redirects.ts');

function freshCreative(t, shows) {
  const originalLoad = Module._load;
  t.mock.method(Module, '_load', function (id, ...args) {
    if (id === './data-core' && args[0]?.filename.endsWith('/src/lib/data-creative.ts')) {
      const read = typeof shows === 'function' ? shows : () => shows;
      return { getAllShows: read, getBroadwayShows: read, slugify: require('../../scripts/lib/url-slug').slugify };
    }
    return originalLoad.call(this, id, ...args);
  });
  const path = require.resolve('../../src/lib/data-creative.ts');
  delete require.cache[path];
  t.after(() => { delete require.cache[path]; });
  return require(path);
}

test('link lookup preserves team and collision rules without reading profile fields', t => {
  let reads = 0;
  const show = {
    id: 'one-2000', slug: 'one-2000', status: 'closed', category: 'broadway', type: 'play',
    get criticScore() { reads++; return { score: 80 }; },
    creativeTeam: [
      { name: 'José Writer and Jane Smith', role: 'Book' },
      { name: 'Jose Writer', role: 'Director' },
      { name: 'Jane Smith and Another Name', role: 'Music Direction' },
    ],
  };
  const creative = freshCreative(t, [show]);
  const check = () => {
    assert.equal(creative.getCreativeLink('José Writer and Jane Smith', 'Book'), '/creative/jose-writer-2');
    assert.equal(creative.getUnifiedSlugForName('José Writer'), 'jose-writer-2');
    assert.equal(creative.getUnifiedSlugForName('Jose Writer'), 'jose-writer');
    assert.equal(creative.getCreativeLink('Jane Smith', 'Book'), '/creative/jane-smith');
    assert.equal(creative.getCreativeLink('Jane Smith and Another Name', 'Music Direction'), null);
    assert.equal(creative.getUnifiedSlugForName('Jane Smith and Another Name'), undefined);
    assert.equal(creative.getCreativeLink('Jane Smith and Unknown', 'Book'), null);
  };
  check();
  assert.equal(reads, 0, 'a link alone must not build the profiles');
  assert.equal(creative.getUnifiedCreativeProfile('jose-writer-2')?.avgScore, 80);
  assert.ok(reads > 0);
  const profileReads = reads;
  check();
  assert.equal(reads, profileReads);
});

test('replacing a catalog invalidates links, collisions and both sets of profiles together', t => {
  const show = name => ({
    category: 'broadway', id: name, slug: name, venue: 'A Theatre', status: 'closed', type: 'play',
    creativeTeam: [{ name, role: 'Director' }],
  });
  let catalog = [show('Jose Writer'), show('José Writer')];
  const creative = freshCreative(t, () => catalog);
  assert.equal(creative.getCreativeLink('José Writer', 'Director'), '/creative/jose-writer-2');
  assert.equal(creative.getAllUnifiedCreativeProfiles().length, 2);
  assert.equal(creative.getCreativeProfiles('director').length, 2);
  catalog = [show('José Writer')];
  assert.equal(creative.getUnifiedSlugForName('José Writer'), 'jose-writer');
  assert.equal(creative.getCreativeLink('Jose Writer', 'Director'), '/creative/jose-writer', 'another spelling of the same address still links (BRO-10379)');
  assert.equal(creative.getCreativeLink('Nobody Here', 'Director'), null, 'no page, no link');
  assert.equal(creative.getUnifiedCreativeProfile('jose-writer-2', {}), undefined);
  assert.equal(creative.getUnifiedCreativeProfile('jose-writer')?.name, 'José Writer');
  assert.equal(creative.getCreativeProfiles('director').length, 1);
  catalog = [show('Jane Smith')];
  assert.equal(creative.getAllUnifiedCreativeProfiles()[0].name, 'Jane Smith');
  assert.equal(creative.getCreativeLink('José Writer', 'Director'), null);
});

test('real profile builder merges team credits in both indexes and links directly to the first collaborator', t => {
  const base = { category: 'broadway', venue: 'A Theatre', status: 'closed', type: 'musical', openingDate: '2000-01-01' };
  const shows = [
    { ...base, id: 'one-2000', slug: 'one-2000', creativeTeam: [
      { name: 'José Writer and Jane Smith', role: 'Book, Music & Lyrics' },
      { name: 'Jane Smith', role: 'Book' },
    ] },
    { ...base, id: 'two-2001', slug: 'two-2001', creativeTeam: [{ name: 'Jose Writer', role: 'Book' }] },
    { ...base, id: 'three-2002', slug: 'three-2002', creativeTeam: [{ name: 'Jane Smith', role: 'Director' }] },
  ];
  const creative = freshCreative(t, shows);
  const profiles = creative.getAllUnifiedCreativeProfiles();
  assert.deepEqual(profiles.map(p => p.name).sort(), ['Jane Smith', 'Jose Writer', 'José Writer']);
  const jane = profiles.find(p => p.name === 'Jane Smith');
  assert.equal(jane.showCount, 2, 'duplicate individual and team credits count each show once');
  assert.deepEqual(jane.shows.find(s => s.slug === 'one-2000').roles, ['Book, Music & Lyrics', 'Book']);
  assert.deepEqual(jane.categories, ['playwright', 'composer', 'lyricist', 'director']);
  for (const category of ['playwright', 'composer', 'lyricist']) {
    const index = creative.getCreativeProfiles(category);
    assert.ok(index.some(p => p.name === 'José Writer'));
    assert.ok(index.some(p => p.name === 'Jane Smith'));
    assert.ok(!index.some(p => p.name.includes(' and ')));
    assert.equal(index.find(p => p.name === 'Jane Smith').shows.filter(s => s.slug === 'one-2000').length, 1);
  }
  assert.equal(creative.getUnifiedSlugForName('Jose Writer'), 'jose-writer');
  assert.equal(creative.getUnifiedSlugForName('José Writer'), 'jose-writer-2');
  assert.equal(creative.getCreativeLink('José Writer and Jane Smith', 'Book'), '/creative/jose-writer-2');
  assert.equal(creative.getUnifiedSlugForName('José Writer and Jane Smith'), 'jose-writer-2');
  const { entries } = buildNameSlugRedirects({ shows });
  for (const old of ['jose-writer-and-jane-smith', 'jos-writer-and-jane-smith']) {
    assert.equal(creative.getUnifiedCreativeProfile(old, entries)?.name, 'José Writer');
    assert.deepEqual(resolvePathRedirect(entries, `/creative/${old}`), { pathname: '/creative/jose-writer-2', status: 301 });
    assert.ok(!creative.getUnifiedCreativeSlugs().includes(old));
  }
  assert.equal(shows[0].creativeTeam[0].name, 'José Writer and Jane Smith', 'source data stays intact');
});

// BRO-10379: comparison pages linked creators with no page, and London shows linked a venue with no page.
test('comparison and show pages ask the page lookups before linking a creator or a London venue', () => {
  const src = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const compare = src('src/app/compare/[shows]/page.tsx');
  assert.match(compare, /getCreativeLink\(member\.name, member\.role\)/);
  assert.doesNotMatch(compare, /\/creative\/|\$\{roleSlug\}/);
  assert.match(src('src/app/show/[slug]/page.tsx'), /londonVenueHidden = londonVenueHasNoPage\(show\)/);
});
