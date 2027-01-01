// BRO-10436: a run listed as moving house mid-run keeps its reviews of the new house.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { urlNamesOtherNyHouse } = require('../../scripts/lib/census-other-place.js');

const show = { category: 'off-broadway', title: 'The Government Inspector', venue: 'The Duke on 42nd Street', openingDate: '2017-06-01', closingDate: '2017-08-20' };
const url = 'https://caroleditosti.com/2017/07/25/the-government-inspector-starring-michael-urie-at-new-world-stages/';

test('the recorded move is this run', () => assert.equal(urlNamesOtherNyHouse(url, show), null));
test('another production of the same title still reads it as another staging', () => assert.equal(urlNamesOtherNyHouse(url, { ...show, openingDate: '2019-06-01' }), 'new-world-stages'));
