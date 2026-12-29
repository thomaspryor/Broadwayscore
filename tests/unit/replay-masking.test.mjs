// The privacy page promises session replays hide the text on My Shows and
// diary pages, the signed-in name in the menu, and saved notes on show
// pages. The recorder hides any element carrying its default `ph-mask`
// class (and everything inside it), so each of those spots must keep it.
// Without this, a markup refactor would quietly drop the class and the
// privacy copy would stop being true (BRO-4525).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

const MASKED = [
  // [file, a fragment that must sit on a ph-mask element, what it hides]
  ['src/app/my-shows/MyShowsClient.tsx', 'data-testid="my-shows-content" className="ph-mask', 'the signed-in My Shows page'],
  ['src/app/diary-show/[id]/DiaryShowClient.tsx', 'className="ph-mask max-w-2xl', 'the diary page'],
  ['src/components/HamburgerMenu.tsx', 'className="ph-mask text-sm font-semibold text-white truncate">{profile?.display_name || email', 'the menu name/email'],
  ['src/components/show-page/ShowHeroRedesign.tsx', 'className="ph-mask text-sm text-gray-400 italic', 'saved notes on show pages'],
  ['src/app/unsubscribe/UnsubscribeClient.tsx', 'className="ph-mask text-fg-muted text-sm mb-8">', 'the unsubscribe email'],
];

for (const [file, fragment, what] of MASKED) {
  test(`replays hide ${what}`, () => {
    assert.ok(read(file).includes(fragment), `${file} lost its ph-mask class (privacy page promises replays hide ${what})`);
  });
}

test('the recorder keeps its default mask class', () => {
  const src = read('src/components/AnalyticsWrapper.tsx');
  assert.ok(!/maskTextClass\s*:/.test(src), 'AnalyticsWrapper overrides maskTextClass; the ph-mask markup would stop working');
});

// BRO-6170: diary photos are private images; the recorder's default block
// class keeps them (and their signed URLs) out of replays entirely.
for (const [file, fragment, what] of [
  ['src/components/my-shows/feed/FeedTab.tsx', '<div className="ph-no-capture">', 'the photo Feed'],
  ['src/components/my-shows/feed/PhotoLightbox.tsx', 'className="ph-no-capture relative bg-black"', 'the full-size photo view'],
  ['src/components/my-shows/feed/ReviewPhotosField.tsx', 'className="ph-no-capture mb-3"', "the rating editor's photo row"],
  // Shows added by hand (BRO-10232): the typed name is private to the reader.
  ['src/app/diary-show/[id]/OwnShowClient.tsx', '<div className="ph-no-capture">\n          <DiaryShowClient', 'the page of a show added by hand'],
  ['src/components/my-shows/OwnShowSheet.tsx', "'ph-mask ph-no-capture w-full", 'the add-a-show form'],
  ['src/components/user/PlanSheet.tsx', "${privateTitle ? 'ph-no-capture' : ''}", 'the plan sheet of a show added by hand'],
  ['src/components/user/AddToCalendarButtons.tsx', "${privateTitle ? 'ph-no-capture' : ''}", 'the calendar sheet of a show added by hand'],
]) {
  test(`replays never record ${what}`, () => {
    assert.ok(read(file).includes(fragment), `${file} lost its ph-no-capture class (private content would reach session replays)`);
  });
}

