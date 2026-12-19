import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { testControlForDeadness } = createRequire(import.meta.url)('./ux-dead-control.js');

function fixture({ failClick = false, changed = false, navigate = false } = {}) {
  let clicked = false;
  const loc = {
    count: async () => 1,
    evaluate: async () => 1,
    click: async () => { if (failClick) throw new Error('pointer intercepted'); clicked = true; },
  };
  const page = {
    mouse: { move: async () => {} },
    waitForTimeout: async () => {},
    url: () => clicked && navigate ? '/next' : '/current',
    screenshot: async () => Buffer.from(clicked && changed ? 'after' : 'before'),
  };
  return { page, loc };
}

test('a blocked pointer click on a hidden skip link is inconclusive', async () => {
  const { page, loc } = fixture({ failClick: true });
  assert.equal(await testControlForDeadness(page, loc), null);
});

test('a clicked visible button still detects dead and changed controls', async () => {
  for (const [options, expected] of [[{}, { dead: true }], [{ changed: true }, { dead: false }], [{ navigate: true }, { dead: false, navigated: true }]]) {
    const { page, loc } = fixture(options);
    assert.deepEqual(await testControlForDeadness(page, loc), expected);
  }
});
