/**
 * PostHog with only the features this site uses (BRO-9800). The stock
 * 'posthog-js' entry also ships surveys, product tours, support chat, logs,
 * no-code experiments and error tracking: 137kB gzipped on every page, of which
 * 50kB was switched off in the project. What we keep: page views, clicks,
 * rage clicks and page leaves (Analytics), flags, session replay, and the
 * PostHog toolbar.
 *
 * Turning on one of the others in PostHog does nothing until its bundle is
 * added here (posthog-js/dist/extension-bundles). Always load this module with
 * a dynamic import; guard: tests/unit/perf-lazy-loading.test.ts.
 */
import posthog from 'posthog-js/dist/module.slim';
import {
  AnalyticsExtensions,
  FeatureFlagsExtensions,
  SessionReplayExtensions,
  ToolbarExtensions,
} from 'posthog-js/dist/extension-bundles';

export const POSTHOG_EXTENSIONS = {
  ...AnalyticsExtensions,
  ...FeatureFlagsExtensions,
  ...SessionReplayExtensions,
  ...ToolbarExtensions,
};

export default posthog;
