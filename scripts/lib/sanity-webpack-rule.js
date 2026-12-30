'use strict';
// BRO-10137: sanity calls `React.captureOwnerStack?.()`, which React only
// exports in development. The call is guarded, so for sanity's own files a
// missing export is a warning, not a failed build.
module.exports = {
  sanityExportsRule: {
    test: /[\\/]node_modules[\\/]sanity[\\/]lib[\\/]/,
    parser: { importExportsPresence: 'warn' },
  },
};
