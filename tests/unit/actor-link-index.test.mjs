import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import Module, { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const unregister = require('tsx/cjs/api').register();
after(unregister);

test('cast links use the same identities as profiles without building every performer history', t => {
  const show = id => ({ id, title: id, slug: id, category: 'broadway', type: 'play', status: 'open' });
  let shows = [show('first'), show('second')];
  const member = (showId, name, ibdbPersonId, castType = 'obc') => ({ showId, name, ibdbPersonId, castType, role: 'Swing' });
  const cast = { entries: [
    member('first', 'No ID'), member('other', 'Other Market', 'outside'),
    member('first', 'Jose Lopez', 'a'), member('second', 'Jose Lopez', 'b'),
    member('first', 'José López', 'b', 'current'),
    member('second', 'Another Name', 'b', 'replacement'),
  ] };
  let profilesRead = 0, filters = 0;
  const original = Module._load;
  t.mock.method(Module, '_load', function (id, ...rest) {
    if (rest[0]?.filename.endsWith('/src/lib/data-actors.ts')) {
      if (id === './data-core') return { getAllShows: () => shows, getBroadwayShows: () => { filters++; return [...shows]; },
        slugify: require('../../scripts/lib/url-slug').slugify };
      if (id === './data-audience') return { getAudienceBuzz: () => { profilesRead++; return null; } };
      if (id === '../../data/cast-manifest.json') return cast;
      if (id === '../../data/actor-images.json') return {};
      if (id === '../../data/slug-redirects-compact.json') return {};
    }
    return original.call(this, id, ...rest);
  });
  const location = require.resolve('../../src/lib/data-actors.ts');
  delete require.cache[location];
  t.after(() => { delete require.cache[location]; });
  const actors = require(location);
  assert.deepEqual([...actors.getActorSlugMap([])], []);
  const snapshot = actors.getActorSlugMap(['b', 'a', 'missing', 'b', 'outside']);
  assert.deepEqual([...snapshot],
    [['b', 'jose-lopez-2'], ['a', 'jose-lopez']]);
  const isolated = actors.getActorSlugMap(['a']);
  isolated.clear();
  assert.equal(actors.getActorSlug('a'), 'jose-lopez');
  assert.equal(actors.getActorSlug('missing'), null);
  assert.equal(actors.getActorSlug('b'), 'jose-lopez-2');
  assert.equal(filters, 1, 'one filter across all the link requests');
  assert.equal(profilesRead, 0);
  const before = actors.getAllActorProfiles();
  assert.equal(before.length, 2);
  assert.equal(actors.getActorBySlug('jose-lopez-2').name, 'José López');
  assert.ok(profilesRead > 0);
  shows = [show('second')];
  assert.equal(actors.getActorSlug('b'), 'jose-lopez');
  assert.equal(actors.getActorSlug('a'), null);
  assert.equal(actors.getActorBySlug('jose-lopez-2', {}), undefined);
  assert.equal(actors.getActorBySlug('jose-lopez').ibdbPersonId, 'b');
  cast.entries = [member('second', 'Jane Doe', 'new')];
  const priorFilters = filters;
  assert.deepEqual(actors.getAllActorSlugs(), ['jane-doe']);
  const builtReads = profilesRead;
  assert.equal(actors.getActorSlug('b'), null);
  assert.equal(actors.getAllActorProfiles()[0].name, 'Jane Doe');
  assert.equal(filters, priorFilters + 1, 'a profile-first visit shares the show filter with the link index');
  assert.equal(profilesRead, builtReads, 'the second profile call reuses the same work');
  assert.equal(actors.getActorBySlug(actors.getActorSlug('new')).ibdbPersonId, 'new');
  cast.entries = [member('second', 'Laura Patel', 'next')];
  assert.deepEqual([...actors.getActorSlugMap(['new', 'next'])], [['next', 'laura-patel']]);
  assert.deepEqual(actors.getAllActorSlugs(), ['laura-patel']);
  assert.deepEqual([...snapshot], [['b', 'jose-lopez-2'], ['a', 'jose-lopez']]);
  assert.equal(before.length, 2);
});
