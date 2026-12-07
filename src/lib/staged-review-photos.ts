import { newPhotoId } from './review-photo-model';

/** Upload after the review insert. A photo failure must not retry the saved rating. */
export async function uploadStagedReviewPhotos(files: File[] | undefined, userId: string, reviewId?: string): Promise<string | null> {
  if (!files?.length) return null;
  let photos: typeof import('./review-photos') | null = null;
  try { photos = await import('./review-photos'); } catch { /* report every photo as failed */ }
  let failed = 0;
  for (const file of files) {
    if (!reviewId || !photos) { failed++; continue; }
    try { await photos.uploadReviewPhoto({ userId, reviewId, photoId: newPhotoId(), file }); } catch { failed++; }
  }
  if (reviewId && photos) photos.emitReviewPhotosChanged(reviewId);
  return failed ? `${failed === 1 ? 'A photo' : `${failed} photos`} didn’t upload. Add ${failed === 1 ? 'it' : 'them'} from your entry in My Ratings & Reviews.` : null;
}
