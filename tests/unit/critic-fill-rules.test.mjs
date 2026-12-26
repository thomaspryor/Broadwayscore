import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { shouldFillDefaultCritic, needsDefaultCriticFill } = require('../../scripts/lib/critic-fill-rules');

describe('shouldFillDefaultCritic', () => {
  test('null/undefined outlet entry → false', () => {
    assert.strictEqual(shouldFillDefaultCritic(null), false);
    assert.strictEqual(shouldFillDefaultCritic(undefined), false);
  });

  test('outlet entry without defaultCritic → false', () => {
    assert.strictEqual(shouldFillDefaultCritic({}), false);
    assert.strictEqual(shouldFillDefaultCritic({ tier: 1 }), false);
    assert.strictEqual(shouldFillDefaultCritic({ defaultCritic: null }), false);
    assert.strictEqual(shouldFillDefaultCritic({ defaultCritic: '' }), false);
  });

  test('outlet entry with defaultCritic and no multiAuthor flag → true (current behavior preserved)', () => {
    assert.strictEqual(
      shouldFillDefaultCritic({ defaultCritic: 'Don Aucoin', tier: 3 }),
      true
    );
  });

  test('outlet entry with defaultCritic and multiAuthor=false → true', () => {
    assert.strictEqual(
      shouldFillDefaultCritic({ defaultCritic: 'Don Aucoin', multiAuthor: false }),
      true
    );
  });

  test('outlet entry with defaultCritic and multiAuthor=true → false (the fix)', () => {
    // The Recs case: defaultCritic was Erin Muldoon but bylines rotate.
    assert.strictEqual(
      shouldFillDefaultCritic({ defaultCritic: 'Erin Muldoon', multiAuthor: true }),
      false
    );
  });

  test('multiAuthor=true alone (no defaultCritic) → false', () => {
    assert.strictEqual(
      shouldFillDefaultCritic({ multiAuthor: true }),
      false
    );
  });

  test('multiAuthor truthy values other than literal true → still fills (strict equality)', () => {
    // Defensive: only literal `true` suppresses. Stray truthy values (e.g., a
    // string "true" left over from a hand edit) should NOT silently change
    // behavior — they should look wrong, not pretend to work.
    assert.strictEqual(
      shouldFillDefaultCritic({ defaultCritic: 'X', multiAuthor: 'true' }),
      true
    );
    assert.strictEqual(
      shouldFillDefaultCritic({ defaultCritic: 'X', multiAuthor: 1 }),
      true
    );
  });
});

// BRO-9989: 69 live reviews at The Interested Bystander carried the site's own name, which the fill skipped
// and the published row then dropped to null, although the registry names the site's one writer.
describe('needsDefaultCriticFill', () => {
  const { isPlaceholderCritic } = require('../../scripts/lib/critic-display-name');
  const { outlets } = require('../../data/outlet-registry.json');
  const needs = (name, id) => needsDefaultCriticFill(name, !!name && isPlaceholderCritic(name, outlets[id].displayName, { id, ...outlets[id] }));

  test('blank, Unknown and the outlet\'s own name need the default critic', () => {
    for (const name of [null, '', 'Unknown', 'unnamed', 'Interested Bystander', 'The Interested Bystander']) {
      assert.strictEqual(needs(name, 'the-interested-bystander'), true, String(name));
    }
  });
  test('a person\'s name does not', () => {
    assert.strictEqual(needs('Cary Wong', 'the-interested-bystander'), false);
    assert.strictEqual(needs('Someone Else', 'the-interested-bystander'), false);
  });
  test('the rebuild uses it for the fill', () => {
    const src = require('fs').readFileSync(new URL('../../scripts/rebuild-all-reviews.js', import.meta.url), 'utf8');
    assert.match(src, /needsDefaultCriticFill\(crit, isPlaceholderBylineFor\(data\.criticName, oid\)\)/);
  });
});
