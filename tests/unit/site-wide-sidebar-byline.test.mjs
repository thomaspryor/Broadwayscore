// BRO-10300: a name printed only below a blog's post navigation is not the review's author.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { extractByline } = require('../../scripts/lib/content-quality.js');

const body = 'The orchestra plays with real warmth and the staging moves briskly from scene to scene. '.repeat(20);

test('a sidebar name after post navigation is not a byline', () => {
  for (const marker of ['Post navigation Previous "The Wolves" Next "Hail Chuck" Leave a Reply', 'More Stories']) {
    assert.equal(extractByline(`${body}${marker} Reviewed by Wayne Mell`).found, false, marker);
  }
});

test('a byline at the end of the article, above the navigation, is still read', () => {
  const r = extractByline(`${body} Reviewed by Jodie Jacobs Post navigation Previous Next Reviewed by Wayne Mell`);
  assert.equal(r.name, 'Jodie Jacobs');
});

test('the same words early in an article do not cut it', () => {
  const r = extractByline(`More Stories from the stage follow. ${body} Reviewed by Jodie Jacobs`);
  assert.equal(r.name, 'Jodie Jacobs');
});
