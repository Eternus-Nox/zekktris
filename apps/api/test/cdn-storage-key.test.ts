import { describe, it, expect, afterAll } from 'vitest';
import { promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import { env } from '../src/env';
import { validate } from '../src/lib/validate';
import { errorHandler } from '../src/middleware';
import { cdnRouter, CDN_CACHE_CONTROL } from '../src/routes/cdn';
import { nextSnowflake } from '../src/snowflake';
import {
  cdnUrlFor,
  deleteAttachmentFile,
  isStorageKey,
  newStorageKey,
  openAttachmentForRead,
  parseCdnAttachmentId,
  saveUploadedFile,
  storageKeyOfCdnUrl,
  storedFileDir,
} from '../src/services/uploads';
import { canShrinkPictures } from '../src/lib/media';
import { png as makePng } from './helpers/pictures';

// Stored files sit under a random key (/cdn/<id>/<key>/<name>). The id is a
// snowflake (an upload timestamp plus small counters) and many names are fixed
// ("photo.jpg", our own "thumb.webp"), so without the key a private image's
// URL could be found by trying timestamps against the public-read CDN.

const createdDirs: string[] = [];
afterAll(async () => {
  for (const d of createdDirs) await fs.rm(d, { recursive: true, force: true });
});
function track(attachmentId: bigint): void {
  createdDirs.push(path.join(env.UPLOAD_DIR, attachmentId.toString()));
}

describe('storage keys', () => {
  it('are 22 base64url characters of fresh randomness', () => {
    const keys = new Set(Array.from({ length: 200 }, () => newStorageKey()));
    expect(keys.size).toBe(200);
    for (const k of keys) expect(isStorageKey(k)).toBe(true);
    expect(isStorageKey('short')).toBe(false);
    expect(isStorageKey('a'.repeat(23))).toBe(false);
    expect(isStorageKey('../../../../../../etc/x')).toBe(false);
  });

  it('build and parse /cdn URLs, keyed and older keyless', () => {
    const key = 'AbCdEfGhIjKlMnOpQrSt_-';
    expect(cdnUrlFor(5n, key, 'my photo.webp')).toBe(`/cdn/5/${key}/my%20photo.webp`);
    expect(cdnUrlFor(5n, null, 'a&b.png')).toBe('/cdn/5/a%26b.png');
    expect(storageKeyOfCdnUrl(`/cdn/5/${key}/my%20photo.webp`)).toBe(key);
    expect(storageKeyOfCdnUrl('/cdn/5/photo.webp')).toBeNull();
    expect(storageKeyOfCdnUrl('/cdn/5/short/photo.webp')).toBeNull();
    expect(storageKeyOfCdnUrl('https://elsewhere.test/x.png')).toBeNull();
    expect(storageKeyOfCdnUrl(null)).toBeNull();
    // Everything that keys on the id (GC, avatar cleanup, retention) still finds it.
    expect(parseCdnAttachmentId(`/cdn/123/${key}/thumb.webp`)).toBe(123n);
    expect(parseCdnAttachmentId('/cdn/9223372036854775807/a.png')).toBe(9223372036854775807n);
    expect(parseCdnAttachmentId('/cdn/9223372036854775808/a.png')).toBeNull();
    expect(storedFileDir(7n, `/cdn/7/${key}/x.webp`)).toBe(path.join(env.UPLOAD_DIR, '7', key));
    expect(storedFileDir(7n, '/cdn/7/x.webp')).toBe(path.join(env.UPLOAD_DIR, '7'));
  });
});

describe('saveUploadedFile storage layout', () => {
  it('stores each upload under its own random key and returns that URL', async () => {
    const mk = () => new File([new Uint8Array([104, 105])], 'photo.txt', { type: 'text/plain' });
    const a = await saveUploadedFile(mk());
    const b = await saveUploadedFile(mk());
    track(a.attachmentId);
    track(b.attachmentId);

    for (const s of [a, b]) {
      const key = storageKeyOfCdnUrl(s.url);
      expect(key).not.toBeNull();
      expect(s.url).toBe(`/cdn/${s.attachmentId}/${key}/photo.txt`);
      expect(s.filename).toBe('photo.txt'); // the display name is untouched
      expect(s.diskPath).toBe(path.join(env.UPLOAD_DIR, s.attachmentId.toString(), key!, 'photo.txt'));
      expect((await fs.stat(s.diskPath)).isFile()).toBe(true);
      // Nothing at the guessable keyless path.
      await expect(
        fs.stat(path.join(env.UPLOAD_DIR, s.attachmentId.toString(), 'photo.txt')),
      ).rejects.toThrow();
    }
    // Same name, different keys.
    expect(storageKeyOfCdnUrl(a.url)).not.toBe(storageKeyOfCdnUrl(b.url));
  });

  it('gives an encrypted thumbnail its own id and key', async () => {
    const main = new File([new Uint8Array([1, 2, 3])], 'IMG_1.jpg.zke', {
      type: 'application/octet-stream',
    });
    const thumb = new File([new Uint8Array([9, 9])], 'thumb.zke', {
      type: 'application/octet-stream',
    });
    const saved = await saveUploadedFile(main, { encryptedThumb: thumb });
    track(saved.attachmentId);
    track(saved.thumbnail!.attachmentId);
    expect(saved.filename).toBe('IMG_1.jpg.zke'); // clients key E2EE off the .zke suffix
    const tKey = storageKeyOfCdnUrl(saved.thumbnail!.url);
    expect(tKey).not.toBeNull();
    expect(tKey).not.toBe(storageKeyOfCdnUrl(saved.url));
    expect(saved.thumbnail!.url).toBe(`/cdn/${saved.thumbnail!.attachmentId}/${tKey}/thumb.zke`);
  });

  it.runIf(canShrinkPictures())('server thumbnails are no longer at a guessable /cdn/<id>/thumb.webp', async () => {
    const png = makePng(900, 600, () => [200, 30, 30]);
    const saved = await saveUploadedFile(new File([new Uint8Array(png)], 'photo.png', { type: 'image/png' }), {
      makeServerThumbnail: true,
    });
    track(saved.attachmentId);
    expect(saved.thumbnail).not.toBeNull();
    const t = saved.thumbnail!;
    track(t.attachmentId);
    const tKey = storageKeyOfCdnUrl(t.url);
    expect(tKey).not.toBeNull();
    expect(t.url).toBe(`/cdn/${t.attachmentId}/${tKey}/thumb.webp`);
    expect((await fs.stat(path.join(env.UPLOAD_DIR, t.attachmentId.toString(), tKey!, 'thumb.webp'))).isFile()).toBe(true);
    await expect(fs.stat(path.join(env.UPLOAD_DIR, t.attachmentId.toString(), 'thumb.webp'))).rejects.toThrow();
  });
});

describe('openAttachmentForRead', () => {
  it('opens a keyed file only with its key, and never leaves its own directory', async () => {
    const saved = await saveUploadedFile(new File([new Uint8Array([1, 2, 3, 4])], 'a.txt', { type: 'text/plain' }));
    track(saved.attachmentId);
    const key = storageKeyOfCdnUrl(saved.url)!;
    const id = saved.attachmentId;

    const ok = await openAttachmentForRead(id, 'a.txt', key);
    expect(ok?.size).toBe(4);
    (ok?.stream as unknown as { destroy?: () => void })?.destroy?.();
    // "<key>/<name>" as the filename (guildBackup reads URLs that way).
    const rel = await openAttachmentForRead(id, `${key}/a.txt`);
    expect(rel?.size).toBe(4);
    (rel?.stream as unknown as { destroy?: () => void })?.destroy?.();

    expect(await openAttachmentForRead(id, 'a.txt')).toBeNull(); // keyless path
    expect(await openAttachmentForRead(id, 'a.txt', newStorageKey())).toBeNull(); // wrong key
    expect(await openAttachmentForRead(id, 'a.txt', '..')).toBeNull(); // not a key
    expect(await openAttachmentForRead(id, '../../etc/passwd')).toBeNull();

    // One attachment's read can't reach into another attachment's directory.
    const other = await saveUploadedFile(new File([new Uint8Array([7])], 'b.txt', { type: 'text/plain' }));
    track(other.attachmentId);
    const otherKey = storageKeyOfCdnUrl(other.url)!;
    const otherOk = await openAttachmentForRead(other.attachmentId, 'b.txt', otherKey);
    expect(otherOk).not.toBeNull();
    (otherOk?.stream as unknown as { destroy?: () => void })?.destroy?.();
    expect(await openAttachmentForRead(id, `../${other.attachmentId}/${otherKey}/b.txt`)).toBeNull();
  });
});

describe('deleteAttachmentFile', () => {
  // Message delete, avatar/icon replacement, stickers and purge all remove a
  // file by id alone; the key one level down must go with it.
  it('removes a keyed upload entirely', async () => {
    const saved = await saveUploadedFile(new File([new Uint8Array([5, 6])], 'gone.txt', { type: 'text/plain' }));
    track(saved.attachmentId);
    const idDir = path.join(env.UPLOAD_DIR, saved.attachmentId.toString());
    expect((await fs.stat(saved.diskPath)).isFile()).toBe(true);
    await deleteAttachmentFile(saved.attachmentId);
    await expect(fs.stat(idDir)).rejects.toThrow();
  });
});

describe('cdn route guards (no database needed)', () => {
  const app = new Hono();
  app.route('/cdn', cdnRouter);
  app.onError(errorHandler);
  const id = nextSnowflake().toString();

  it('rejects a middle segment that is not a storage key', async () => {
    expect((await app.request(`/cdn/${id}/not-a-key/photo.webp`)).status).toBe(400);
    // "..%2F..%2Fetc" decodes to "../../etc": not a key either.
    expect((await app.request(`/cdn/${id}/..%2F..%2Fetc/passwd`)).status).toBe(400);
  });

  it('treats an encoded-slash path with a bad key as missing', async () => {
    expect((await app.request(`/cdn/${id}/nope%2Fphoto.webp`)).status).toBe(404);
  });

  // serveCdnFile compares the name with stored filenames and re-encodes it to
  // rebuild a stored URL, so it relies on a path parameter arriving decoded
  // exactly once ("%20" → " ", "%2520" → "%20"), as the cdn routes read them.
  it('receives path parameters decoded exactly once', async () => {
    const probe = new Hono();
    probe.get(
      '/:attachmentId/:key/:filename',
      validate('param', z.object({ attachmentId: z.string(), key: z.string(), filename: z.string() })),
      (c) => c.json(c.req.valid('param')),
    );
    const res = await probe.request(`/1/${newStorageKey()}/my%20photo%2520x%26y.webp`);
    const params = (await res.json()) as { filename: string };
    expect(params.filename).toBe('my photo%20x&y.webp');
    expect(cdnUrlFor(1n, 'k'.repeat(22), 'my photo%20x&y.webp')).toBe(
      `/cdn/1/${'k'.repeat(22)}/my%20photo%2520x%26y.webp`,
    );
  });

  it('uses private caching for everything it serves', () => {
    expect(CDN_CACHE_CONTROL).toBe('private, max-age=31536000, immutable');
  });
});

// ── ops/Caddyfile ──────────────────────────────────────────────────────────
// Caddy serves /cdn off disk and writes the access log; both changes live in
// its config, so guard them here. (Validated live with `caddy validate`.)

const CADDYFILE = readFileSync(path.join(__dirname, '../../../ops/Caddyfile'), 'utf8');

describe('ops/Caddyfile', () => {
  it('serves /cdn files with private caching only', () => {
    const cdn = CADDYFILE.slice(CADDYFILE.indexOf('handle @cdnfile'), CADDYFILE.indexOf('file_server', CADDYFILE.indexOf('handle @cdnfile')));
    expect(cdn).toContain('header Cache-Control "private, max-age=31536000, immutable"');
    expect(cdn).not.toMatch(/Cache-Control "public/);
  });

  it('leaves what is secret in an address out of both logs', () => {
    for (const field of ['request>uri', 'request>headers>Referer', 'resp_headers>Location']) {
      const rules = CADDYFILE.split(`${field} multi_regexp {`).slice(1).map((after) => after.slice(0, after.indexOf('}')).trim());
      expect(rules, field).toEqual(['import secrets', 'import secrets']);
    }
    // The list itself, as Go would read it.
    const list = CADDYFILE.slice(CADDYFILE.indexOf('(secrets) {')).split('\n}')[0]!.split('\n').slice(1);
    const rules = list.map((line) => {
      const [, from, to] = line.trim().split(' ') as [string, string, string];
      return { from: new RegExp(from.replace('(?i)', ''), from.startsWith('(?i)') ? 'gi' : 'g'), to: to.replace('${1}', '$1') };
    });
    const logged = (address: string) => rules.reduce((text, { from, to }) => text.replace(from, to), address);
    const cases: [string, string][] = [
      ['/api/webhooks/12/SECRET', '/api/webhooks/12/REDACTED'],
      ['/api/webhooks/12/SECRET/slack?wait=true', '/api/webhooks/12/REDACTED?wait=true'],
      // A library made this one in its own way.
      ['/api/v10/webhooks/12/SECRET-0123456789abcdef?wait=true', '/api/v10/webhooks/12/REDACTED?wait=true'],
      ['/api/v10/webhooks/12/SECRET-0123456789abcdef/github', '/api/v10/webhooks/12/REDACTED/github'],
      ['/api/v1/webhooks/12/avatar', '/api/v1/webhooks/12/avatar'],
      ['/api/webhooks/SECRET', '/api/webhooks/REDACTED'],
      ['//API//Webhooks//12//SECRET', '//API//Webhooks//12//REDACTED'],
      ['/cdn/12/SECRETSECRETSECRETSECR/SECRET.png?w=100', '/cdn/12/REDACTED?w=100'],
      ['/CDN//12/SECRET/cat.webp', '/CDN//12/REDACTED'],
      ['/invite/SECRET', '/invite/REDACTED'],
      ['/api/v1/invites/SECRET/accept', '/api/v1/invites/REDACTED/accept'],
      ['/api/v1/users/@me/device-tokens/SECRET', '/api/v1/users/@me/device-tokens/REDACTED'],
      ['/api/v1/admin/security/words/SECRET', '/api/v1/admin/security/words/REDACTED'],
      ['/reset-password?token=SECRET&x=1', '/reset-password?token=REDACTED&x=1'],
      ['/livekit/rtc?access_token=SECRET.a.b&auto_subscribe=1', '/livekit/rtc?access_token=REDACTED&auto_subscribe=1'],
      // What only looks like it stays.
      ['/x?mytoken=1&token_type=bearer', '/x?mytoken=1&token_type=bearer'],
      ['/api/v1/channels/12/messages?limit=50', '/api/v1/channels/12/messages?limit=50'],
    ];
    for (const [address, left] of cases) {
      expect(logged(address)).toBe(left);
      // The step from http to https, and the page from which a request comes.
      expect(logged(`https://chat.example.com${address}`)).toBe(`https://chat.example.com${left}`);
    }
  });
});
