// LIVE-DATA-LANE: reads data/outlet-registry.json (read by the test). Runs in check-corpus-drift.yml, not test.yml's blocking batch (BRO-7101).
/**
 * Primary-domain collision gate (card 39b637c5-416f-81db).
 *
 * >1 outlet sharing a primary domain makes URL-based outlet resolution
 * ambiguous — the resolver picks one winner and the loser can never be
 * identified from a URL (telegraph.co.uk → sunday-telegraph mis-homed 161
 * reviews at T3). Only declared EDITION_PAIRS may share a domain.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..', '..');
const require = createRequire(import.meta.url);
const { EDITION_PAIRS, DECLARED_ALIAS_OVERLAPS, findUndeclaredDomainCollisions, wouldCauseDomainCollision } =
  require(resolve(ROOT, 'scripts/lib/outlet-registry-domain-collisions.js'));

describe('findUndeclaredDomainCollisions', () => {
  test('flags two outlets sharing an undeclared primary domain', () => {
    const collisions = findUndeclaredDomainCollisions({
      'some-blog': { domain: 'someblog.com' },
      'some-blog-2': { domain: 'someblog.com' },
      'other': { domain: 'other.com' },
    });
    assert.deepStrictEqual(collisions, [
      { domain: 'someblog.com', outletIds: ['some-blog', 'some-blog-2'] },
    ]);
  });

  test('declared edition pairs pass', () => {
    const collisions = findUndeclaredDomainCollisions({
      telegraph: { domain: 'telegraph.co.uk' },
      'sunday-telegraph': { domain: 'telegraph.co.uk' },
      'express-uk': { domain: 'express.co.uk' },
      'sunday-express': { domain: 'express.co.uk' },
      timeout: { domain: 'timeout.com' },
      'timeout-london': { domain: 'timeout.com' },
    });
    assert.deepStrictEqual(collisions, []);
  });

  test('a third outlet squatting on a declared-pair domain still fails', () => {
    const collisions = findUndeclaredDomainCollisions({
      telegraph: { domain: 'telegraph.co.uk' },
      'sunday-telegraph': { domain: 'telegraph.co.uk' },
      'telegraph-squatter': { domain: 'telegraph.co.uk' },
    });
    assert.strictEqual(collisions.length, 1);
    assert.deepStrictEqual(collisions[0].outletIds,
      ['sunday-telegraph', 'telegraph', 'telegraph-squatter']);
  });

  test('www prefix and case are normalized before grouping', () => {
    const collisions = findUndeclaredDomainCollisions({
      a: { domain: 'www.SomeBlog.com' },
      b: { domain: 'someblog.com' },
    });
    assert.strictEqual(collisions.length, 1);
    assert.strictEqual(collisions[0].domain, 'someblog.com');
  });

  test('outlets without a domain are ignored', () => {
    assert.deepStrictEqual(findUndeclaredDomainCollisions({
      a: { displayName: 'No Domain' },
      b: { domain: '' },
      c: { domain: 'unique.com' },
    }), []);
  });

  test('EDITION_PAIRS is exactly the five known masthead splits', () => {
    assert.deepStrictEqual(EDITION_PAIRS.map((p) => [...p].sort()), [
      ['sunday-telegraph', 'telegraph'],
      ['express-uk', 'sunday-express'],
      ['sunday-times', 'times-uk'], // BRO-5137
      ['daily-mail', 'mail-on-sunday'], // BRO-5373
      ['timeout', 'timeout-chicago', 'timeout-london', 'timeout-sydney'], // BRO-8393, BRO-10429
    ]);
  });

  test('flags an outlet whose domainAliases claims another outlet\'s primary domain (task #1270)', () => {
    const collisions = findUndeclaredDomainCollisions({
      'real-outlet': { domain: 'realoutlet.com' },
      'squatter': { domain: 'squatter.com', domainAliases: ['realoutlet.com'] },
    });
    assert.deepStrictEqual(collisions, [
      { domain: 'realoutlet.com', outletIds: ['real-outlet', 'squatter'] },
    ]);
  });

  test('two outlets whose domainAliases both claim the same third host still collide', () => {
    const collisions = findUndeclaredDomainCollisions({
      a: { domain: 'a.com', domainAliases: ['shared.com'] },
      b: { domain: 'b.com', domainAliases: ['shared.com'] },
    });
    assert.deepStrictEqual(collisions, [
      { domain: 'shared.com', outletIds: ['a', 'b'] },
    ]);
  });

  test('an outlet is not flagged against itself when its own domain equals its own domainAlias', () => {
    assert.deepStrictEqual(findUndeclaredDomainCollisions({
      a: { domain: 'a.com', domainAliases: ['a.com', 'www.a.com'] },
    }), []);
  });

  test('DECLARED_ALIAS_OVERLAPS pairs are covered (domainAliases-only collisions)', () => {
    const collisions = findUndeclaredDomainCollisions({
      ap: { domain: 'apnews.com', domainAliases: ['abcnews.go.com'] },
      'abc-news': { domain: 'abcnews.go.com' },
    });
    assert.deepStrictEqual(collisions, []);
  });

  test('DECLARED_ALIAS_OVERLAPS is exactly the one known domain/domainAlias overlap', () => {
    // Was four until 2026-09-07 (BRO-2921), when chicago-sun-times/suntimes was
    // MERGED rather than declared and suntimes was deleted from the registry.
    assert.deepStrictEqual(DECLARED_ALIAS_OVERLAPS.map((p) => [...p].sort()), [
      ['abc-news', 'ap'],
    ]);
  });

});

describe('wouldCauseDomainCollision', () => {
  test('flags a candidate whose inferred domain is already claimed (task #1776)', () => {
    assert.strictEqual(
      wouldCauseDomainCollision({ 'times-uk': { domain: 'thetimes.co.uk' } }, 'the-times-barbican', 'thetimes.co.uk'),
      true
    );
  });

  test('allows a candidate whose domain is unclaimed', () => {
    assert.strictEqual(
      wouldCauseDomainCollision({ 'times-uk': { domain: 'thetimes.co.uk' } }, 'some-new-outlet', 'someblog.com'),
      false
    );
  });

  test('does not flag a candidate with no domain', () => {
    assert.strictEqual(
      wouldCauseDomainCollision({ 'times-uk': { domain: 'thetimes.co.uk' } }, 'the-times-barbican', null),
      false
    );
  });

  test('a candidate joining a declared EDITION_PAIRS domain is not flagged', () => {
    assert.strictEqual(
      wouldCauseDomainCollision({ timeout: { domain: 'timeout.com' } }, 'timeout-london', 'timeout.com'),
      false
    );
  });

  test('flags a candidate whose primary domain is claimed by an existing outlet only via domainAliases (task #1270 pattern)', () => {
    assert.strictEqual(
      wouldCauseDomainCollision(
        { squatter: { domain: 'squatter.com', domainAliases: ['thetimes.co.uk'] } },
        'the-times-barbican',
        'thetimes.co.uk'
      ),
      true
    );
  });

  test('an empty registry never collides', () => {
    assert.strictEqual(wouldCauseDomainCollision({}, 'the-times-barbican', 'thetimes.co.uk'), false);
  });
});

describe('current registry', () => {
  test('data/outlet-registry.json has no undeclared primary-domain collisions', () => {
    const registry = JSON.parse(readFileSync(resolve(ROOT, 'data/outlet-registry.json'), 'utf8'));
    const collisions = findUndeclaredDomainCollisions(registry.outlets || registry);
    assert.deepStrictEqual(collisions, [],
      `undeclared collisions: ${JSON.stringify(collisions)} — merge the duplicates, fix the domain, or declare the pair in EDITION_PAIRS`);
  });

  // BRO-2921 prevention. Deleting a duplicate outlet from the registry while
  // leaving its DECLARED_ALIAS_OVERLAPS line behind is the specific mistake
  // that merge could make, and nothing caught it: the declaration tests above
  // use a synthetic fixture and a hardcoded list, and findUndeclaredDomainCollisions
  // never checks that a declared id exists. Measured — the suite stayed 19/19
  // green with suntimes already deleted from the live registry and its
  // declaration still in place.
  //
  // A dangling declaration is not inert: it permanently suppresses collision
  // reporting for that pair, so a genuinely new outlet later taking the freed
  // id would be waved through the gate this module exists to enforce.
  //
  // SCOPE, deliberately narrow: this asserts only that both declared ids still
  // EXIST. It does not assert the pair still overlaps, so resolving a duplicate
  // by dropping a domainAlias while keeping both ids would still leave an
  // equally suppressive declaration and still pass here. Tightening it to
  // "every declared pair must actually collide when declarations are ignored"
  // is the stronger form, left undone because it needs its own revert-check.
  test('every id in DECLARED_ALIAS_OVERLAPS and EDITION_PAIRS exists in the live registry', () => {
    const registry = JSON.parse(readFileSync(resolve(ROOT, 'data/outlet-registry.json'), 'utf8'));
    const outlets = registry.outlets || registry;
    for (const [label, pairs] of [
      ['DECLARED_ALIAS_OVERLAPS', DECLARED_ALIAS_OVERLAPS],
      ['EDITION_PAIRS', EDITION_PAIRS],
    ]) {
      for (const pair of pairs) {
        for (const id of pair) {
          assert.ok(
            Object.prototype.hasOwnProperty.call(outlets, id),
            `${label} declares "${id}" but no such outlet exists in data/outlet-registry.json — a merged/deleted outlet left a dangling declaration, which silently suppresses collision reporting for that pair`,
          );
        }
      }
    }
  });
});

describe('validate-data wiring', () => {
  test('validate-data.js calls the collision gate', () => {
    const contents = readFileSync(resolve(ROOT, 'scripts/validate-data.js'), 'utf8');
    assert.match(contents, /require\(['"]\.\/lib\/outlet-registry-domain-collisions['"]\)/,
      'validate-data.js must import the collision gate');
    const calls = contents.match(/validateOutletRegistryDomainCollisions\(\)/g) || [];
    assert.ok(calls.length >= 1, 'validateOutletRegistryDomainCollisions() must be called in the main flow');
  });
});
