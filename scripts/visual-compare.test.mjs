// BRO-9346: visual-compare.mjs only compares against the real site and needs a real reason to waive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validate, parseArgs } from './visual-compare.mjs';

test('refuses a non-site live page, a missing --new and a thin waiver', () => {
  assert.match(validate({ live: 'https://example.com', new: 'a.png', out: 'o.png' }), /broadwayscorecard\.com/);
  assert.match(validate({ live: 'https://broadwayscorecard.com/show/hamilton', out: 'o.png' }), /--new/);
  assert.equal(validate({ live: 'https://broadwayscorecard.com/show/hamilton', new: 'a.png', out: 'o.png' }), null);
  assert.match(validate({ waive: 'nah', for: 'a.png' }), /15 characters/);
  assert.match(validate({ waive: 'a chart with nothing like it on the site' }), /--for/);
});

test('parses --key=value and bare flags', () => {
  assert.deepEqual(parseArgs(['--live=https://x', '--full', '--width=390']), { live: 'https://x', full: true, width: '390' });
});
