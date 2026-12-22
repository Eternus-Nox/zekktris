/**
 * File names in the admin storage list
 * ------------------------------------
 * A row's `filename` is the stored file relative to its upload directory:
 * "<key>/<name>" for newer uploads (the random key is the part of the file's
 * URL nobody can guess), plain "<name>" for older ones. The list shows the
 * name; the preview URL needs the whole value.
 */

/** The file's own name: what follows the last "/". */
export function storageFileName(filename: string): string {
  return filename.slice(filename.lastIndexOf('/') + 1) || filename;
}

/** The file's URL: /cdn/<id>/<key>/<name>, or /cdn/<id>/<name> for an older one. */
export function storageFileUrl(id: string, filename: string): string {
  // Each segment encoded on its own, so the "/" after the key stays a path
  // separator: the same URL the upload stored.
  return `/cdn/${id}/${filename.split('/').map(encodeURIComponent).join('/')}`;
}
