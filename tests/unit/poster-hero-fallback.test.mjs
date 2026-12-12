import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Guard the poster slots that select one URL before rendering an image.
for (const file of [
  'src/components/TourCityPicker.tsx',
  'src/app/rush/page.tsx',
  'src/app/lotteries/page.tsx',
  'src/app/west-end/rush/page.tsx',
  'src/app/west-end/lotteries/page.tsx',
  'src/app/west-end/standing-room/page.tsx',
]) {
  test(`${file} falls back from poster to thumbnail to hero`, () => {
    const source = readFileSync(file, 'utf8');
    assert.match(source, /show\.images\?\.poster\s*\|\|\s*show\.images\?\.thumbnail\s*\|\|\s*show\.images\?\.hero/);
    // The ticket pages also choose the URL inside the img src expression.
    if (file !== 'src/components/TourCityPicker.tsx') {
      assert.match(source, /show\.images\.poster\s*\|\|\s*show\.images\.thumbnail\s*\|\|\s*show\.images\.hero/);
    }
  });
}

test('homepage preload uses the same hero fallback as FeaturedRowServer', () => {
  assert.match(readFileSync('src/app/page.tsx', 'utf8'), /s\.images\?\.poster\s*\|\|\s*s\.images\?\.thumbnail\s*\|\|\s*s\.images\?\.hero/);
});
