// BRO-8011: the weekly full IndexNow run must not share a cancel-in-progress group
// with the 6-hourly sitemap runs (06:23 would cancel the 06:17 Sunday run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
const y = fs.readFileSync('.github/workflows/submit-indexnow.yml', 'utf8');
test('weekly full cron has its own concurrency group', () => {
  const crons = [...y.matchAll(/cron: '([^']+)'/g)].map((m) => m[1]);
  const weekly = crons.find((c) => c.endsWith('* * 0'));
  assert.ok(weekly, 'weekly cron present');
  const group = y.match(/^  group: (.*)$/m)[1];
  assert.ok(group.includes(`github.event.schedule == '${weekly}'`), 'group keyed on the weekly cron string');
  assert.ok(y.includes(`"$EVENT_SCHEDULE" = "${weekly}"`), 'mode step uses the same cron string');
});
