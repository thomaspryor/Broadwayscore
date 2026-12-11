const assert = require('assert');
const { archiveCapturesReviewPage } = require('./archive-date-guard');
const review = 'https://www.theatermania.com/news/review-x_1/';
assert(!archiveCapturesReviewPage({ url: review, archiveOrgUrl: 'http://web.archive.org/web/20260123021100/https://www.theatermania.com/shows/new-york-city-theater/off-broadway/x_2/' }), 'show-page capture must be rejected');
assert(archiveCapturesReviewPage({ url: review, archiveOrgUrl: 'http://web.archive.org/web/20260311003846/https://www.theatermania.com/news/review-x_1/' }), 'same-page capture accepted');
assert(archiveCapturesReviewPage({ url: 'http://www.theasy.com/a.php', archiveOrgUrl: 'http://web.archive.org/web/2017/http://www.theasy.com:80/a.php' }), 'port/www normalised');
assert(!archiveCapturesReviewPage({ url: review }), 'no archive url');
console.log('archive-date-guard: ok');
