import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

for (const file of ['src/components/show-page/ShowHeroRedesign.tsx', 'src/app/my-shows/MyShowsClient.tsx', 'src/app/diary-show/[id]/DiaryShowClient.tsx']) {
  test(`${file} stages and uploads photos for a new rating`, () => {
    const source = readFileSync(file, 'utf8');
    assert.match(source, /stagePhotos=\{/);
    assert.match(source, /uploadStagedReviewPhotos\(\s*data\.photos/);
    assert.match(source, /supabaseRestInsert<\{ id\?: string \}>/);
  });
}
