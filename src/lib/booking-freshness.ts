/** Age of the imported listings, not the time until the performance. */
export function isBookingFeedCurrent(importedAt: number | undefined, now: number): boolean {
  if (typeof importedAt !== 'number' || !Number.isFinite(importedAt) || !Number.isFinite(now)) return false;
  const age = now - importedAt;
  return age >= -5 * 60000 && age <= 48 * 3600000;
}
