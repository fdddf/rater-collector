/** What the Worker accepts, and its size cap — see LIMITS in src/types.ts. */
const ACCEPTED = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];
const MAX_BYTES = 5 * 1024 * 1024;
/** The cap on pictures in one message. */
export const MAX_IMAGES = 4;

/**
 * Makes a picked or pasted image something the Worker takes: anything over the cap, or in
 * a format it doesn't accept (GIF, BMP…), is redrawn as a JPEG with its long edge at most
 * 2048px. Anything else goes up untouched.
 */
export async function prepareImage(file: Blob): Promise<Blob> {
  if (ACCEPTED.includes(file.type) && file.size <= MAX_BYTES) return file;

  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2048 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('This browser can’t process the image.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();

  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85));
  if (!blob) throw new Error('The image couldn’t be converted.');
  if (blob.size > MAX_BYTES) throw new Error('The image is still over 5 MB after shrinking it.');
  return blob;
}
