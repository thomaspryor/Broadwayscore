// BRO-10558: a reader saved a rating, then emailed to ask whether it worked and
// who could read it. Every place that writes a rating must confirm the save
// with the shared message, which says who can see it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';

const WRITES_A_RATING = /saveNewReview\(\{|supabaseRest(?:Insert|Update)(?:<[^>]*>)?\(\s*'reviews'/;
// The importer says it on its own review screen, before anything is saved.
const OWN_WORDING = { 'src/app/my-shows/ImportShows.tsx': /ratings are private until you choose to share them/ };

const writers = globSync('src/**/*.tsx').map((f) => f.replaceAll('\\', '/')).filter((f) => WRITES_A_RATING.test(readFileSync(f, 'utf8')));

test('the scan still finds the known rating writers', () => {
  for (const f of ['src/components/show-page/ShowHeroRedesign.tsx', 'src/app/my-shows/MyShowsClient.tsx', 'src/app/diary-show/[id]/DiaryShowClient.tsx', 'src/components/user/LocalRatingsMigrator.tsx']) {
    assert.ok(writers.includes(f), `${f} not found`);
  }
});

test('every place that saves a rating says who can see it', () => {
  for (const f of writers) {
    const src = readFileSync(f, 'utf8');
    if (OWN_WORDING[f]) { assert.match(src, OWN_WORDING[f], f); continue; }
    const news = /saveNewReview\(\{|supabaseRestInsert(?:<[^>]*>)?\(\s*'reviews'/.test(src);
    const edits = /supabaseRestUpdate(?:<[^>]*>)?\(\s*'reviews'/.test(src);
    if (news) assert.match(src, /<RatingSavedMessage(?: \/>| updated=\{| count=\{)/, `${f}: a new rating is saved without saying who can see it`);
    if (edits) assert.match(src, /<RatingSavedMessage updated/, `${f}: an edited rating is saved without saying who can see it`);
  }
});

test('My Shows confirms after every kind of save, practice mode included', () => {
  const src = readFileSync('src/app/my-shows/MyShowsClient.tsx', 'utf8');
  const body = src.slice(src.indexOf('const handleInlineRatingSave'), src.indexOf('}, [isMockMode, user, ratingTarget, effectiveRemoveFromWatchlist'));
  assert.equal(body.match(/\bconfirmSaved\(\);/g)?.length, 2);
  assert.ok(body.lastIndexOf('confirmSaved();') > body.lastIndexOf('throw new Error'), 'confirm only after the write succeeded');
});

test('the privacy page admits ratings can be shared by link', () => {
  const src = readFileSync('src/app/privacy/page.tsx', 'utf8').replace(/\s+/g, ' ');
  assert.match(src, /These are visible only to you unless you turn on a shared link/);
});

test('the message never claims only the reader can see it: a diary can be shared by link', () => {
  const src = readFileSync('src/components/user/RatingSavedMessage.tsx', 'utf8');
  assert.match(src, /PRIVATE_UNLESS_SHARED = 'Private unless you share it'/);
});
