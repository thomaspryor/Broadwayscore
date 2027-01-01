// BRO-10436: a review dated inside the show's own run that names another house is a mid-run move, not an earlier staging.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { urlNamesOtherNyHouse } = require('../../scripts/lib/census-other-place.js');

const show = { category: 'off-broadway', title: 'The Government Inspector', venue: 'The Duke on 42nd Street', openingDate: '2017-06-01', closingDate: '2017-08-20' };
const url = (day) => `https://caroleditosti.com/${day}/the-government-inspector-starring-michael-urie-at-new-world-stages/`;

test('dated inside the run: kept', () => assert.equal(urlNamesOtherNyHouse(url('2017/07/25'), show), null));
test('dated before opening: still an earlier staging', () => assert.equal(urlNamesOtherNyHouse(url('2016/07/25'), show), 'new-world-stages'));
