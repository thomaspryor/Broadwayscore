/**
 * What the footer signup band shows for a visitor (BRO-9181). Pure so the
 * rule is tested: never pitch something the visitor already has.
 */
export type FooterSignupBox = 'email' | 'account';

export function footerSignupLayout(s: {
  /** null = not read from storage yet. */
  subscribed: boolean | null;
  signedIn: boolean;
  accountsEnabled: boolean;
}): { boxes: FooterSignupBox[]; confirmation: boolean; pending: boolean } {
  const boxes: FooterSignupBox[] = [];
  // Until storage is read, keep the email slot (drawn invisible) so a
  // subscriber never sees the sign-up form flash and a new visitor's band
  // does not jump when it appears (BRO-9347).
  const pending = s.subscribed === null;
  if (!s.subscribed) boxes.push('email');
  if (s.accountsEnabled && !s.signedIn) boxes.push('account');
  return { boxes, confirmation: s.subscribed === true, pending };
}
