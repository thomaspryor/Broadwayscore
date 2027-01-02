// BRO-10532: date-guard holds that name the show's own theater go to the model vote; streams, return runs and other
// runs' reviews never do.
// LIVE-DATA-LANE: explainExclusion (the real rule set) reads data/critic-registry.json
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const S = require('../../scripts/lib/held-out-settlement.js');

{
  const holds = require('../../scripts/lib/own-run-holds.js');
  const settler = require('../../scripts/settle-held-out-reviews.js');
  const show = { id: 'kims-convenience-regional-2025', title: "Kim's Convenience", venue: 'Merrimack Repertory Theatre, Lowell, MA', category: 'regional', openingDate: '2025-09-24', previewsStartDate: '2025-09-24', closingDate: '2025-10-19' };
  const body = `At Merrimack Repertory Theatre the Kims keep their corner shop. ${'The performances are warm and the staging is sharp. '.repeat(40)}`;
  const held = { outletId: 'artsfuse', criticName: 'Robert Israel', url: 'https://artsfuse.org/1/kims/', publishDate: '2025-11-08', fullText: body,
    wrongProduction: true, wrongProductionNote: 'Date guard: review 2025-11-08 is 13d after 2025-10-19 (close+7d) — likely different production' };
  const hold = (d, s = show) => holds.ownRunHold(d, s, 'wrongProduction', 'x/artsfuse--robert-israel.json');

  test('date-guard hold naming the theater is asked about; city alone or another note is not', () => {
    assert.equal(hold(held), 'dateGuard');
    assert.equal(hold({ ...held, fullText: body.replace('Merrimack Repertory Theatre', 'a Lowell stage') }), null);
    assert.equal(hold({ ...held, wrongProductionNote: 'Same URL correctly belongs in another show' }), null);
  });

  test('a page that says it was written in an earlier year stays hidden', () => {
    assert.equal(hold({ ...held, fullText: `This review is from 2019. ${body}` }), null);
  });

  test('a streamed showing or a return run is never put to the vote', () => {
    assert.equal(hold({ ...held, fullText: `Now streaming online. ${body}` }), null);
    assert.equal(hold({ ...held, url: 'https://x.test/review-kims-streaming-online' }), null);
    assert.equal(hold({ ...held, fullText: `It now returns in a bigger space. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `It returns to Merrimack Repertory Theatre this fall. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `A star returns to the West End in this stream-of-consciousness play. ${body}` }), 'dateGuard');
  });

  test('a later return or a link live on another run is that run\'s review', () => {
    const later = { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' };
    assert.equal(settler.belongsElsewhere(held, show, [show, later], new Map()), true);
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map()), false);
    const { canonicalArticleKey } = require('../../scripts/lib/review-normalization.js');
    assert.equal(settler.belongsElsewhere(held, show, [show], new Map([[canonicalArticleKey(held.url), ['kims-tour']]])), true);
  });

  test('short house names, over-long pages and the queue wiring', () => {
    assert.equal(hold({ ...held, fullText: `It returns to the Merrimack. ${body}` }), null);
    assert.equal(hold({ ...held, fullText: `${body}${'x '.repeat(20000)}` }), null);
    const fs = require('node:fs'); const path = require('node:path');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bro10532-'));
    fs.mkdirSync(path.join(dir, show.id));
    fs.writeFileSync(path.join(dir, show.id, 'a.json'), JSON.stringify(held));
    const collect = (shows) => settler.collectOwnRunRows({ shows, showsById: { [show.id]: show }, showDirs: [show.id], reviewDir: dir }).map((r) => r.file);
    assert.deepEqual(collect([show]), [`${show.id}/a.json`]);
    assert.deepEqual(collect([show, { ...show, id: 'kims-2026', openingDate: '2025-11-01', previewsStartDate: '2025-11-01', closingDate: '2025-11-30' }]), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('the prompt gives the run dates, and a unanimous vote clears with the honoured marker', async () => {
    assert.match(S.buildPrompt(show, held, []), /closed 2025-10-19[\s\S]*PAGE TEXT:/);
    const vote = (verdict) => S.settleRecord({ cls: 'M' }, held, { show, filePath: 'x/a.json', explain: holds.explainForVote, voterCount: 2,
      prompt: () => 'PAGE TEXT:', castVote: async () => [{ model: 'a', verdict }, { model: 'b', verdict }] });
    const yes = await vote('review');
    assert.equal(yes.next.wrongProduction, false);
    assert.equal(yes.next.wrongProductionManualClear, true);
    assert.equal((await vote('not_review')).next.wrongProduction, true);
  });
}
