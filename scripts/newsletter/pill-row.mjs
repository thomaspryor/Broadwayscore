// Label pills side by side (MUSICAL, REVIVAL, REOPENED). The space between them
// is what the plain-text copy of the email, screen readers and inbox previews
// read: without it two labels became one word, "PLAYREOPENED" (BRO-10355).
export function pillRow(...pills) {
  return pills.filter(Boolean).join(' ');
}
