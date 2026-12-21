// BRO-9671: comma-inverted venue names must classify like their canonical form.
import test from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'node:module';
const v = createRequire(import.meta.url)('./venue-classification.js');

test('comma-inverted Theatre Royal Haymarket is West End', () => {
  for (const name of ['Theatre Royal Haymarket', 'Haymarket, Theatre Royal', 'Theatre Royal, Haymarket']) {
    assert.strictEqual(v.isWestEndVenue(name), true, name);
    assert.strictEqual(v.isOffWestEndVenue(name), false, name);
  }
});

test('comma variants do not invent West End matches', () => {
  for (const name of ['Theatre Royal, Bath', 'Almeida, Islington', 'Haymarket, Basingstoke', 'Young Vic']) {
    assert.strictEqual(v.isWestEndVenue(name), false, name);
  }
});

test('sanitizeVenueForWrite canonicalises inverted known venues only', () => {
  assert.strictEqual(v.sanitizeVenueForWrite('Haymarket, Theatre Royal'), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite(' Theatre Royal, Haymarket '), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite('Theatre Royal Haymarket'), 'Theatre Royal Haymarket');
  assert.strictEqual(v.sanitizeVenueForWrite('Theatre Royal, Bath'), 'Theatre Royal, Bath');
});
