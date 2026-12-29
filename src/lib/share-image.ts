/**
 * Hand a picture to the platform share sheet, or download it when the browser
 * cannot share files (most desktops). The picture twin of share-link.ts.
 *
 * Have the blob ready BEFORE the tap: iOS Safari opens the sheet only while
 * the tap's user activation is fresh.
 *
 *   'shared'    the sheet completed
 *   'cancelled' the person closed the sheet (do nothing, no error)
 *   'saved'     no file sharing here; the picture was downloaded
 * Any other failure throws, so the caller can say so.
 */
export type ShareImageOutcome = 'shared' | 'cancelled' | 'saved';

/** True when this browser can put a PNG in its share sheet. */
export function canShareImages(): boolean {
  if (typeof navigator === 'undefined' || typeof File === 'undefined') return false;
  try {
    return !!navigator.canShare?.({ files: [new File([''], 'x.png', { type: 'image/png' })] });
  } catch {
    return false;
  }
}

export async function shareOrSaveImage(blob: Blob, filename: string, text?: string): Promise<ShareImageOutcome> {
  const file = new File([blob], filename, { type: blob.type || 'image/png' });
  if (navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], text });
      return 'shared';
    } catch (e) {
      if ((e as { name?: string })?.name === 'AbortError') return 'cancelled';
      throw e;
    }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
  return 'saved';
}
