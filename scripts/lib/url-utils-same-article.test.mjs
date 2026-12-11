// BRO-9178: sameArticleUrl treats www/scheme as the same article, but never merges different paths or hosts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { sameArticleUrl } = createRequire(import.meta.url)('./url-utils');

test('www, scheme, query and trailing slash do not make a different article', () => {
  assert.equal(sameArticleUrl('https://www.a.com/x/y/', 'https://a.com/x/y?utm=1'), true);
  assert.equal(sameArticleUrl('http://www.a.com/x', 'https://a.com/x'), true);
});
test('different path, different host, and a host that merely ends in the same name stay different', () => {
  assert.equal(sameArticleUrl('https://a.com/x', 'https://a.com/y'), false);
  assert.equal(sameArticleUrl('https://a.com/x', 'https://b.com/x'), false);
  assert.equal(sameArticleUrl('https://a.com/x', 'https://sub.a.com/x'), false);
  assert.equal(sameArticleUrl('https://a.com/x', 'https://nota.com/x'), false);
  assert.equal(sameArticleUrl('', 'https://a.com/x'), false);
});
test('standard.co.uk id rule still applies', () => {
  assert.equal(sameArticleUrl('https://www.standard.co.uk/a-review-b123.html', 'https://standard.co.uk/other-slug-b123.html'), true);
});
