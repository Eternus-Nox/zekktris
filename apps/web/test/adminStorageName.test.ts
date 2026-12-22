import { describe, expect, it } from 'vitest';
import { storageFileName, storageFileUrl } from '../src/lib/adminStorageName';

// The admin storage list names newer files "<key>/<name>": the list shows the
// name, and the preview URL is the upload's own /cdn/<id>/<key>/<name>.
const KEY = 'AbCdEfGhIjKlMnOpQrSt_-';

describe('storageFileName', () => {
  it('shows only the name of a keyed file', () => {
    expect(storageFileName(`${KEY}/photo.jpg`)).toBe('photo.jpg');
    expect(storageFileName(`${KEY}/my photo #1.png`)).toBe('my photo #1.png');
  });

  it('leaves an older keyless name as it is', () => {
    expect(storageFileName('photo.jpg')).toBe('photo.jpg');
  });

  it('never shows an empty name', () => {
    expect(storageFileName(`${KEY}/`)).toBe(`${KEY}/`);
  });
});

describe('storageFileUrl', () => {
  it('keeps the key as its own path segment', () => {
    expect(storageFileUrl('123', `${KEY}/photo.jpg`)).toBe(`/cdn/123/${KEY}/photo.jpg`);
    expect(storageFileUrl('123', `${KEY}/my photo #1.png`)).toBe(
      `/cdn/123/${KEY}/my%20photo%20%231.png`,
    );
  });

  it('builds the same URL as before for an older keyless file', () => {
    const name = 'my photo #1.png';
    expect(storageFileUrl('123', name)).toBe(`/cdn/123/${encodeURIComponent(name)}`);
  });
});
