// BRO-9256: an opera at a non-Met house carries its venue in the market label ("at BAM Harvey
// Theater"); the "still running" FAQ (FAQPage JSON-LD) must not print the venue twice.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getShowFAQs } from '../../src/lib/seo';

const base = { id: 'x', title: 'What to Wear', slug: 'x', type: 'opera', category: 'off-broadway', status: 'open', reviews: [], cast: [], creativeTeam: [] };
const running = (show) => getShowFAQs(show).find((f) => f.question.startsWith('Is What to Wear still running')).answer;

test('non-Met opera FAQ names the house once', () => {
  const a = running({ ...base, venue: 'BAM Harvey Theater' });
  assert.match(a, /playing at BAM Harvey Theater\./);
  assert.doesNotMatch(a, /BAM Harvey Theater at BAM Harvey Theater/);
  const la = running({ ...base, venue: 'LA Opera, Los Angeles, CA' });
  assert.doesNotMatch(la, /at LA Opera, Los Angeles, CA at LA Opera/);
});

test('Met opera FAQ keeps its "at the Met" wording', () => {
  assert.match(running({ ...base, venue: 'Metropolitan Opera House' }), /playing at Metropolitan Opera House at the Met\./);
});
