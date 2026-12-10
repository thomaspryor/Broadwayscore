// The iOS app's bucket function for its sharded static feeds (BRO-9111 person
// pages, BRO-9116 critic pages): one small file per bucket, so a tap fetches a
// few KB instead of a whole index. The app mirrors this exact function; the
// test vectors in tests/unit/mobile-bucket.test.ts are shared with the app's
// test so both sides pick the same file. Changing MOBILE_BUCKETS or the hash
// renames every shard and breaks every installed app: bump the feeds' schema
// versions instead.

export const MOBILE_BUCKETS = 1024;

/** FNV-1a 32-bit of the slug, mod MOBILE_BUCKETS, as three hex digits. */
export function mobileBucket(slug: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < slug.length; i++) {
    h ^= slug.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return (h % MOBILE_BUCKETS).toString(16).padStart(3, '0');
}
