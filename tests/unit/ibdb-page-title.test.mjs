import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const { ibdbPageTitle } = require('../../scripts/lib/ibdb-cast.js');
const title = (html) => ibdbPageTitle(new JSDOM(`<html>${html}</html>`).window.document);

test('BRO-10182: the title is read from the current IBDB layout', () => {
  assert.equal(title('<head><title>x</title></head><body><div class="title"><div><h3 class="title-label">Carmen Jones</h3></div></div><h1>More Productions by Opening Date</h1></body>'), 'Carmen Jones');
});

test('the old layout still works', () => {
  assert.equal(title('<body><h1 class="iblock"> Hamilton </h1></body>'), 'Hamilton');
});

test('BRO-10182: another layout change falls back to the page <title>', () => {
  assert.equal(title('<head><title>Carmen Jones – Broadway Musical – Original | IBDB</title></head><body></body>'), 'Carmen Jones');
  assert.equal(title('<head><title>Spider-Man: Turn Off the Dark – Broadway Musical – Original | IBDB</title></head>'), 'Spider-Man: Turn Off the Dark');
});

test('a page that is not a production has no title', () => {
  assert.equal(title('<head><title>IBDB: Internet Broadway Database</title></head><body></body>'), null);
  assert.equal(title('<head><title>Just a moment...</title></head>'), null);
});
