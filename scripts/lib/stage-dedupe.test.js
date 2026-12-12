const test = require('node:test'); const assert = require('node:assert/strict');
const { buildHaveProd } = require('./stage-dedupe.js');
const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').trim();
const shows = [
  { title: 'A Christmas Carol', venue: 'The Old Globe, San Diego, CA', openingDate: '2025-11-20', city: 'san-diego-ca' },
  { title: 'Noises Off', venue: 'inkBoat, Oakland, CA', openingDate: '2026-06-01', localOnly: true, city: 'san-francisco-ca' },
  { title: 'Elsewhere', venue: 'The Old Globe, X', openingDate: '2026-06-01', city: 'boston-ma' },
];
const have = buildHaveProd(shows, 'san-diego-ca', norm);
test('same production within 150 days is already a show', () => assert.ok(have({ title: 'A Christmas Carol', theatre: 'The Old Globe', start: '2025-12-01' })));
test('remount a year later is not', () => assert.ok(!have({ title: 'A Christmas Carol', theatre: 'The Old Globe', start: '2026-11-25' })));
test('one-word venue matches via localOnly row', () => assert.ok(have({ title: 'Noises Off', theatre: 'inkBoat', start: '2026-06-10' })));
test('other hub rows ignored', () => assert.ok(!have({ title: 'Elsewhere', theatre: 'The Old Globe', start: '2026-06-01' })));
