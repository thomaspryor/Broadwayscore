'use strict';

// App Store badge for reader emails (BRO-9680). The listing URL is read from
// src/config/app-store.ts (BRO-9578) so there is one source of truth. Mail
// clients block SVG, so emails use a hosted PNG on broadwayscorecard.com.
const fs = require('fs');
const path = require('path');

const BADGE_PNG_URL = 'https://broadwayscorecard.com/images/app/app-store-badge-email.png';
// 360x120 source rendered at 140x47 (retina-sharp, matches the badge's 3:1 ratio).
const BADGE_W = 140;
const BADGE_H = 47;

function readAppStoreUrl() {
  const src = fs.readFileSync(path.join(__dirname, '../../src/config/app-store.ts'), 'utf8');
  const id = /APP_STORE_ID\s*=\s*'(\d+)'/.exec(src);
  if (!id) throw new Error('app-store-email: APP_STORE_ID not found in src/config/app-store.ts');
  return `https://apps.apple.com/us/app/broadway-scorecard/id${id[1]}`;
}

/** Listing URL with the same UTM trio the other email links carry (Apple ignores them; ct feeds App Store Connect). */
function appStoreEmailUrl(utmSource) {
  const q = `utm_source=${encodeURIComponent(utmSource)}&utm_medium=email&utm_campaign=app_promo&ct=${encodeURIComponent('email_' + utmSource)}`;
  return `${readAppStoreUrl()}?${q.replace(/&/g, '&amp;')}`;
}

/** Bare inline fragment: the badge image inside its link. */
function buildAppStoreBadgeHtml(utmSource) {
  return `<a href="${appStoreEmailUrl(utmSource)}" target="_blank" rel="noopener" style="text-decoration:none;display:inline-block;"><img src="${BADGE_PNG_URL}" width="${BADGE_W}" height="${BADGE_H}" alt="Download on the App Store" style="display:block;border:0;outline:none;width:${BADGE_W}px;height:${BADGE_H}px;"></a>`;
}

/** Footer row: badge centered, used at the bottom of reader emails. */
function buildAppStoreFooterRowHtml(utmSource, { font = '' } = {}) {
  return `<tr><td align="center" style="padding:20px 0 20px;"><p style="margin:0 0 10px;font-size:13px;color:rgba(255,255,255,0.6);line-height:1.6;${font ? `font-family:${font};` : ''}">Broadway Scorecard is on iPhone.</p>${buildAppStoreBadgeHtml(utmSource)}</td></tr>`;
}

module.exports = { BADGE_PNG_URL, appStoreEmailUrl, buildAppStoreBadgeHtml, buildAppStoreFooterRowHtml };
