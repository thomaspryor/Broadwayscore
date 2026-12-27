'use strict';

// BRO-10076. Keep validation independent of the build. Loading next.config.js
// also generates site-image-versions.json, even during a read-only check.
function imageRemotePatterns() {
  return [
    // Shared CDN. Allow only our Contentful space (first path segment).
    { protocol: 'https', hostname: 'images.ctfassets.net', pathname: '/6pezt69ih962/**' },
  ];
}

module.exports = { imageRemotePatterns };
