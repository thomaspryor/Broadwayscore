/**
 * What the site says once a rating is saved, and who can see it (BRO-10558).
 * A reader saved a rating, then had to email to ask whether it worked and who
 * reads it. Every rating-save toast uses this, so none can leave that out
 * (tests/unit/rating-saved-says-who-sees-it.test.mjs).
 *
 * "unless you share it", because the owner of a diary can hand out a link to
 * their Seen list (ShareDiaryModal): "only you can see it" would be untrue then.
 */
const PRIVATE_UNLESS_SHARED = 'Private unless you share it';
const PRIVATE_UNLESS_SHARED_MANY = 'Private unless you share them';

export default function RatingSavedMessage({ updated = false, count = 1 }: { updated?: boolean; count?: number }) {
  return (
    <>
      {updated ? 'Updated in' : count > 1 ? `${count} shows saved to` : 'Saved to'} <a href="/my-shows" className="underline">My Shows</a>
      {/* Its own line: in one run of text a phone broke it as "Private unless / you share it". */}
      <span className="block font-normal">{count > 1 ? PRIVATE_UNLESS_SHARED_MANY : PRIVATE_UNLESS_SHARED}</span>
    </>
  );
}
