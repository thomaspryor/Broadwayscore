import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { controlsProblem, choicesCss, choicesText, buildMockup } from './adjustable-mockup.mjs';

const poster = { id: 'poster', label: 'Poster size', type: 'range', min: 64, max: 128, value: 80, unit: 'px', css: '.card img { width: $v; height: $v }' };
const button = { id: 'btn', label: 'Button', type: 'choice', value: 'gold', options: [{ label: 'Gold', value: 'gold' }, { label: 'White', value: '#fff' }], css: '.b { background: $v }' };
const words = { id: 'cta', label: 'Words', type: 'text', value: 'Get Tickets', selector: '.b span' };
const spec = { title: 'List', controls: [poster, button, words] };
const today = { poster: 80, btn: 'gold', cta: 'Get Tickets' };

test('a good spec passes; broken ones say what is wrong', () => {
  assert.equal(controlsProblem(spec), null);
  const one = (c) => controlsProblem({ title: 'x', controls: [c] });
  assert.match(one({ ...poster, value: undefined }), /today/);
  assert.match(one({ ...poster, value: 200 }), /between/);
  assert.match(one({ ...poster, css: '.card { width: 3px }' }), /\$v/);
  assert.match(one({ ...button, value: 'teal' }), /today's value/);
  assert.match(one({ ...poster, css: '.score-badge { width: $v }' }), /score badge/);
  assert.match(controlsProblem({ title: 'x', controls: [poster, poster] }), /twice/);
});

test('nothing changed means no styles: the mockup opens as the live page', () => {
  assert.equal(choicesCss(spec.controls, today), '');
  assert.match(choicesText(spec, today), /Keep it as it is today/);
});

test('a change fills every $v and is reported beside today\'s value', () => {
  const picked = { ...today, poster: 96, btn: '#fff', cta: 'Buy' };
  assert.equal(choicesCss(spec.controls, picked), '.card img { width: 96px; height: 96px }\n.b { background: #fff }');
  assert.equal(choicesText(spec, picked), 'My choices for "List":\n- Poster size: 96px (today 80px)\n- Button: White (today Gold)\n- Words: Buy (today Get Tickets)');
});

test('the panel lands before the last </body> and its data cannot close the script', () => {
  const html = buildMockup('<html><body>hi</body></html>', { ...spec, title: '</script><b>' });
  assert.ok(html.endsWith('</script></body></html>'));
  assert.equal(html.split('</script>').length, 2);
});

test('the panel works in a browser: change, today, start over, copy with the clipboard blocked', async (t) => {
  const require = createRequire(import.meta.url);
  let browser;
  try {
    const { chromium } = require('playwright');
    browser = await chromium.launch(require('./lib/playwright-exe.js').launchExtras(chromium));
  } catch (e) { t.skip(`no browser here: ${e.message.split('\n')[0]}`); return; }
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const card = '<div class="card"><img alt="" style="width:80px;height:80px"></div><a class="b"><span>Get Tickets</span></a>';
    await page.setContent(buildMockup(`<html><body>${card}</body></html>`, { ...spec, controls: [{ ...poster, css: '.card img { width: $v !important }' }, button, words] }));
    const width = () => page.locator('.card img').evaluate((n) => n.getBoundingClientRect().width);
    const label = () => page.locator('.b span').textContent();
    assert.equal(await width(), 80);
    await page.locator('#mk-poster').fill('96');
    await page.getByRole('button', { name: 'Words' }).click();
    await page.locator('#mk-cta').fill('Buy');
    assert.deepEqual([await width(), await label()], [96, 'Buy']);
    await page.getByRole('button', { name: "Show today's" }).click();
    assert.deepEqual([await width(), await label()], [80, 'Get Tickets']);
    await page.getByRole('button', { name: 'Show mine' }).click();
    assert.equal(await width(), 96);
    await page.evaluate(() => { Object.defineProperty(navigator, 'clipboard', { value: undefined }); document.execCommand = () => false; });
    await page.getByRole('button', { name: 'Copy choices' }).click();
    assert.match(await page.getByLabel('Your choices').inputValue(), /Poster size: 96px \(today 80px\)/);
    assert.ok(await page.getByText('Press and hold').isVisible());
    await page.getByRole('button', { name: 'Start over' }).click();
    assert.deepEqual([await width(), await label()], [80, 'Get Tickets']);
  } finally { await browser.close(); }
});
