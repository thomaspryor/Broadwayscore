// Browse list pages on a phone: the list starts on the first screen (BRO-9598).
//
// Owner report, iPhone, /browse/upcoming-off-broadway-shows: breadcrumb, back
// link, title, a nine-line intro, the count, type pills, a sort row that broke
// onto two lines beside the Critics/Audience switch, and a line of instructions
// filled the whole first screen. No show was visible.
//
// These are source checks on the shared template, so they hold for every
// /browse/<slug> page. The measured check (first card inside a 390x700 screen,
// sort options on one line) is tests/e2e/browse-first-screen.spec.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = rel => readFileSync(path.join(root, rel), 'utf8');
const page = read('src/app/browse/[slug]/page.tsx');
const list = read('src/components/BrowseListClient.tsx');

/** Tailwind order of an element on phones and from sm up, read from its className. */
function orders(className) {
  const phone = /(?:^|\s)order-(\d+)/.exec(className);
  const sm = /(?:^|\s)sm:order-(\d+)/.exec(className);
  assert.ok(phone, `no order class in "${className}"`);
  return { phone: +phone[1], sm: sm ? +sm[1] : +phone[1] };
}
function classOf(re, what) {
  const m = re.exec(page);
  assert.ok(m, `${what} not found in the browse page template`);
  return m[1];
}

test('on phones the list comes straight after the title; intro, count and guide link follow it', () => {
  const intro = orders(classOf(/<p className="([^"]+)">\{config\.intro\}<\/p>/, 'intro paragraph'));
  const count = orders(classOf(/<p className="([^"]+)">\s*\{shows\.length\}/, 'count line'));
  // The guide link is rendered twice so focus order matches the screen at both sizes:
  // the sm+ copy before the list in the HTML, the phone copy after it.
  const guides = [...page.matchAll(/\{matchingGuide && \(\s*<div className="([^"]+)"/g)];
  assert.equal(guides.length, 2, 'one guide link for phones, one from sm up');
  const [guideDesktopClass, guidePhoneClass] = guides.map(g => g[1]);
  assert.match(guideDesktopClass, /(?:^|\s)hidden sm:block(?:\s|$)/, 'first copy shows from sm up only');
  assert.match(guidePhoneClass, /(?:^|\s)sm:hidden(?:\s|$)/, 'second copy shows on phones only');
  assert.ok(guides[0].index < page.indexOf('<BrowseListClient') && page.indexOf('<BrowseListClient') < guides[1].index,
    'HTML order: sm+ guide copy, list, phone guide copy');
  const guide = { phone: orders(guidePhoneClass).phone, sm: orders(guideDesktopClass).sm };
  const listWrap = orders(classOf(/<div className="([^"]+)">\s*<BrowseListClient/, 'list wrapper'));
  const title = orders(classOf(/<h1 className="([^"]+)">\{config\.h1\}<\/h1>/, 'title'));

  assert.ok(title.phone < listWrap.phone, 'phone: title, then the list');
  for (const [name, o] of [['intro', intro], ['count line', count], ['guide link', guide]]) {
    assert.ok(listWrap.phone < o.phone, `phone: the ${name} follows the list`);
  }
  assert.ok(title.sm < intro.sm && intro.sm < count.sm && count.sm < guide.sm && guide.sm < listWrap.sm,
    'sm and up: title, intro, count, guide, list');
});

test('the intro text stays in the page (it is moved on phones, not removed)', () => {
  assert.match(page, /\{config\.intro\}/);
  assert.doesNotMatch(classOf(/<p className="([^"]+)">\{config\.intro\}<\/p>/, 'intro paragraph'), /(?:^|\s)hidden(?:\s|$)/);
});

test('the back link does not take a row on phones (the breadcrumb already links Home)', () => {
  const back = /<Link href="\/" className="([^"]+)">\s*<svg[\s\S]*?All Shows/.exec(page);
  assert.ok(back, 'back link not found');
  assert.match(back[1], /(?:^|\s)hidden sm:inline-flex(?:\s|$)/);
});

test('no line of instructions above the list', () => {
  assert.doesNotMatch(list, /UPCOMING_SAVE_HINT|Tap (a|the) /);
  assert.doesNotMatch(read('src/config/email-list-copy.ts'), /UPCOMING_SAVE_HINT/);
});

test('the Critics/Audience switch sits on the type row, not beside the sort options', () => {
  const typeRow = /\{showTypeFilter && \(\s*<div className="([^"]+)">([\s\S]*?)<\/div>\s*\)\}/.exec(list);
  assert.ok(typeRow, 'type row not found');
  assert.match(typeRow[1], /flex-wrap/, 'the switch moves down whole when the row is too narrow');
  assert.match(typeRow[2], /\{scoreToggle\}/);
  // In the sort row only when there is no type row, and that row wraps as units.
  assert.match(list, /\{!showTypeFilter && scoreToggle\}/);
  assert.equal((list.match(/<ScoreToggle/g) || []).length, 1, 'one switch, defined once');
});

test('tighter pills are opt-in: only the browse list asks for them, so other pill bars keep their size', async () => {
  const bar = read('src/components/show-cards/ToggleBar.tsx');
  assert.match(bar, /tightOnPhones = false/, 'the prop is off unless asked for');
  assert.match(bar, /const tight = tightOnPhones && size === 'compact'/, 'and only applies to compact pills');
  const { execFileSync } = await import('node:child_process');
  const users = execFileSync('grep', ['-rl', 'tightOnPhones', 'src'], { cwd: root, encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(users, ['src/components/BrowseListClient.tsx', 'src/components/show-cards/ToggleBar.tsx']);
});
