// BRO-9117: voice() must refuse a plan with no words instead of voicing a junk clip.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const { voice } = require('../../scripts/video-proto/tts.js');

const out = path.join(os.tmpdir(), 'tts-empty-test');
for (const [label, plan] of [['missing prompt', {}], ['empty string', { prompt: '' }], ['only a direction tag', { prompt: '[curious]   ' }], ['non-string', { prompt: 42 }]]) {
  test(`voice() refuses ${label} before any API call`, async () => {
    await assert.rejects(() => voice(plan, out, 'x'), /no words to speak/);
  });
}
