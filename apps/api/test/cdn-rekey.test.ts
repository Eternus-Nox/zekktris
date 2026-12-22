import { describe, it, expect, afterAll } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { env } from '../src/env';
import { nextSnowflake } from '../src/snowflake';
import { keyedAttachmentUrl } from '../src/services/cdnRekey';
import { findStoredFileDir, newStorageKey } from '../src/services/uploads';

// The re-key of older attachments (services/cdnRekey.ts) puts a random key in
// front of the name and must keep the name segment exactly as stored: the
// new URL has to name the same file, and every copy of the old URL is found
// by exact match.
describe('keyedAttachmentUrl', () => {
  const key = newStorageKey();

  it('puts the key in front of the stored name segment, byte for byte', () => {
    expect(keyedAttachmentUrl('/cdn/123/photo.webp', 123n, key)).toBe(`/cdn/123/${key}/photo.webp`);
    expect(keyedAttachmentUrl('/cdn/123/my%20photo%2B1.webp', 123n, key)).toBe(
      `/cdn/123/${key}/my%20photo%2B1.webp`,
    );
    expect(keyedAttachmentUrl('/cdn/123/.hidden', 123n, key)).toBe(`/cdn/123/${key}/.hidden`);
  });

  it('refuses anything but the keyless URL of that same attachment', () => {
    // Already keyed.
    expect(keyedAttachmentUrl(`/cdn/123/${newStorageKey()}/photo.webp`, 123n, key)).toBeNull();
    // Another attachment's folder.
    expect(keyedAttachmentUrl('/cdn/124/photo.webp', 123n, key)).toBeNull();
    // Not a CDN path, or not one file.
    expect(keyedAttachmentUrl('https://cdn.example/123/photo.webp', 123n, key)).toBeNull();
    expect(keyedAttachmentUrl('/cdn/123/', 123n, key)).toBeNull();
    expect(keyedAttachmentUrl('/cdn/123/a/b/c', 123n, key)).toBeNull();
    // A key that isn't one.
    expect(keyedAttachmentUrl('/cdn/123/photo.webp', 123n, 'short')).toBeNull();
  });
});

// The compression sweep uses this to tell a file that is gone from one an
// interrupted re-key left under a key its row doesn't name yet.
describe('findStoredFileDir', () => {
  const made: string[] = [];
  afterAll(async () => {
    for (const d of made) await fs.rm(d, { recursive: true, force: true });
  });

  async function folder(): Promise<{ id: bigint; dir: string }> {
    const id = nextSnowflake();
    const dir = path.join(env.UPLOAD_DIR, id.toString());
    await fs.mkdir(dir, { recursive: true });
    made.push(dir);
    return { id, dir };
  }

  it('finds an older file at the top of its folder', async () => {
    const { id, dir } = await folder();
    await fs.writeFile(path.join(dir, 'pic.png'), 'x');
    expect(await findStoredFileDir(id, 'pic.png')).toBe(dir);
  });

  it('finds a file under a storage key', async () => {
    const { id, dir } = await folder();
    const key = newStorageKey();
    await fs.mkdir(path.join(dir, key));
    await fs.writeFile(path.join(dir, key, 'pic.png'), 'x');
    expect(await findStoredFileDir(id, 'pic.png')).toBe(path.join(dir, key));
  });

  it('is null when the file is in neither, or only in a folder that is not a key', async () => {
    const { id, dir } = await folder();
    await fs.mkdir(path.join(dir, 'not-a-key'));
    await fs.writeFile(path.join(dir, 'not-a-key', 'pic.png'), 'x');
    await fs.mkdir(path.join(dir, newStorageKey()));
    expect(await findStoredFileDir(id, 'pic.png')).toBeNull();
    expect(await findStoredFileDir(nextSnowflake(), 'pic.png')).toBeNull();
  });
});
