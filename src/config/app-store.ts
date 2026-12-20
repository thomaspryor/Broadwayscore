// Single source of truth for the iPhone app's App Store listing (BRO-9578).
// iPhone only; there is no Android app. Guarded by tests/unit/app-store-promo.test.mjs.
export const APP_STORE_ID = '6760090370';
export const APP_STORE_URL = `https://apps.apple.com/us/app/broadway-scorecard/id${APP_STORE_ID}`;
export const APP_STORE_META_CONTENT = `app-id=${APP_STORE_ID}`;
