import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { wpAttachmentParentUrl } = createRequire(import.meta.url)('./wp-attachment-url.js');
test('attachment page maps to parent post', () => {
  assert.equal(wpAttachmentParentUrl('https://newyorktheater.me/2017/03/12/come-from-way-on-broadway-review-video-and-pics/come-from-away-3-kendra-kassebaum/'),
    'https://newyorktheater.me/2017/03/12/come-from-way-on-broadway-review-video-and-pics/');
});
test('post URL, other hosts and non-strings untouched', () => {
  const post = 'https://newyorktheater.me/2022/10/06/1776-broadway-review/';
  assert.equal(wpAttachmentParentUrl(post), post);
  const np = 'https://nypost.com/2024/07/11/entertainment/oh-mary-review-get-to-the-funniest-show-on-broadway/';
  assert.equal(wpAttachmentParentUrl(np), np);
  assert.equal(wpAttachmentParentUrl(null), null);
});
test('paged, feed and amp routes of a post are not attachments', () => {
  for (const x of ['2', 'feed', 'amp', 'comment-page-2', 'embed']) {
    const u = `https://newyorktheater.me/2017/03/12/post-slug-here/${x}/`;
    assert.equal(wpAttachmentParentUrl(u), u, x);
  }
});
test('underscore and www hosts handled', () => {
  assert.equal(wpAttachmentParentUrl('https://www.newyorktheater.me/2017/03/12/post-slug/img_1234'), 'https://www.newyorktheater.me/2017/03/12/post-slug/');
});
