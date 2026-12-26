// BRO-9971: these lists don't show the questions. The generic answers can
// even describe prices as critic rankings. Keep unrelated lists unchanged.
const listsWithoutGenericFAQ = new Set([
  '/best/highest-rated',
  '/browse/best-off-broadway-shows',
  '/browse/best-west-end-musicals',
  '/browse/broadway-ticket-prices',
  '/browse/broadway-shows-for-teens',
  '/guides/best-broadway-shows-for-teens',
]);

export function omitGenericListFAQ(canonicalPath: string): boolean {
  return listsWithoutGenericFAQ.has(canonicalPath);
}
