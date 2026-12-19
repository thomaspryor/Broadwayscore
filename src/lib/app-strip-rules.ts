// Pure rules for the phone "on iPhone" strip (BRO-9578), kept out of the
// component so tests can require() the real logic.
export const APP_STRIP_DISMISS_KEY = 'bsc_app_strip_dismissed_at';
export const APP_STRIP_DISMISS_DAYS = 30;

export interface AppStripInput {
  userAgent: string;
  standalone: boolean;
  dismissedAt: number | null;
  now: number;
  pathname: string;
}

/** iPhone (not iPad, not Android: there is no Android app). */
export function isIPhone(ua: string): boolean {
  return /iPhone/.test(ua);
}

/** Real Safari runs Apple's own smart banner (apple-itunes-app), so the strip stays off there. */
export function isPlainSafari(ua: string): boolean {
  return /Safari\//.test(ua) && !/(CriOS|FxiOS|EdgiOS|DuckDuckGo|OPiOS|GSA\/|FBAN|FBAV|Instagram|Line\/|Twitter|LinkedInApp|Snapchat|MicroMessenger|Pinterest|musical_ly|BytedanceWebview)/.test(ua);
}

export function shouldShowAppStrip(i: AppStripInput): boolean {
  if (!isIPhone(i.userAgent)) return false;
  if (isPlainSafari(i.userAgent)) return false;
  if (i.standalone) return false;
  if (i.pathname === '/app' || i.pathname.startsWith('/app/')) return false;
  // A dismissal stamped in the future (clock change) is ignored, so it cannot hide the strip forever.
  if (i.dismissedAt && i.now >= i.dismissedAt && i.now - i.dismissedAt < APP_STRIP_DISMISS_DAYS * 86400000) return false;
  return true;
}
