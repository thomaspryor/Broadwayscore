/**
 * Reviews hidden on their date alone that were read one by one and are of this run (BRO-10427, Jan 2027).
 * Each text names this production's theatre with its director or cast. The date guard had read the day a website
 * re-imported its archive as the day the review ran. The list is keyed by file, so a later re-import date cannot
 * hide them again. Names only: no review text here, this repo is public.
 */
const WRONG_DATE = new Set([
  '9-to-5-2009/hollywood-reporter--david-rooney.json',
  'a-streetcar-named-desire-off-broadway-2025/dailybeast--tim-teeman.json',
  'be-more-chill-2019/rollingstone--peter-travers.json',
  'bronx-bombers-2014/variety--marilyn-stasio.json',
  'burn-this-2019/newsday--barbara-schuler.json',
  'butley-2006/theater-life--eric-march.json',
  'finians-rainbow-2009/theater-life--eric-march.json',
  'gore-vidals-the-best-man-2012/hollywood-reporter--david-rooney.json',
  'high-fidelity-2006/theater-life--unknown.json',
  'hughie-2016/hollywood-reporter--david-rooney.json',
  'is-this-a-room-2021/nytg--diep-tran.json',
  'lend-me-a-tenor-2010/hollywood-reporter--frank-scheck.json',
  'looped-2010/theater-life--eric-march.json',
  'mary-jane-2024/wsj--charles-isherwood.json',
  'new-york-new-york-2023/cititour--brian-scott-lipton.json',
  'once-on-this-island-2017/parade--janice-kaplan.json',
  'oslo-2017/escape-into-life--scott-klavan.json',
  'redwood-2025/dailybeast--tim-teeman.json',
  'skeleton-crew-2022/nytg--diep-tran.json',
  'sondheim-on-sondheim-2010/hollywood-reporter--frank-scheck.json',
  'the-cher-show-2018/rollingstone--jerry-portwood.json',
  'the-house-of-blue-leaves-2011/timeout--david-cote.json',
  'the-miracle-worker-2010/hollywood-reporter--frank-scheck.json',
  'the-miracle-worker-2010/theater-life--isa-goldberg.json',
]);
// A monthly magazine's real date: the run closed six weeks before the issue.
const REAL_DATE = new Set(['mano-a-mano-off-broadway-2026/brooklyn-rail--john-hastings.json']);

/** @returns {{ keepDate: boolean }|null} */
function vettedLateReview(showId, file) {
  const key = `${showId}/${file}`;
  if (REAL_DATE.has(key)) return { keepDate: true };
  return WRONG_DATE.has(key) ? { keepDate: false } : null;
}

module.exports = { vettedLateReview, WRONG_DATE, REAL_DATE };
