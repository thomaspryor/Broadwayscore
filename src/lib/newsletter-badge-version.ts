// The pixel version the newsletter badge route (/api/newsletter-badge)
// renders. Must equal BADGE_VERSION in scripts/newsletter/badge-render.mjs
// (tests/unit/award-badge-single-source.test.mjs). The route lets the CDN cache
// only this version; see the route for why (BRO-9682).
export const BADGE_RENDER_VERSION = '4';
