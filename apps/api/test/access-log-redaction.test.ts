import { describe, it, expect, vi, afterEach } from 'vitest';
import { Hono } from 'hono';
import { accessLog, errorHandler, redactPathForLog, requestId } from '../src/middleware';
import { webhooksExecuteRouter } from '../src/routes/webhooks';
import { log } from '../src/log';

describe('accessLog path redaction', () => {
  afterEach(() => vi.restoreAllMocks());

  it('redacts the webhook execute token, keeps the webhook id and other paths', () => {
    expect(redactPathForLog('/api/webhooks/123456789/s3cretTOKENvalue')).toBe(
      '/api/webhooks/123456789/[redacted]',
    );
    expect(redactPathForLog('/api/webhooks/1/tok/github')).toBe('/api/webhooks/1/[redacted]');
    expect(redactPathForLog('/API/Webhooks/1/tok')).toBe('/API/Webhooks/1/[redacted]');
    expect(redactPathForLog('/api/webhooks/s3cretTOKENvalue')).toBe('/api/webhooks/[redacted]');
    expect(redactPathForLog('/api/webhooks/-1/tok')).toBe('/api/webhooks/[redacted]');
    expect(redactPathForLog('/api/v1/webhooks/123')).toBe('/api/v1/webhooks/123');
    // An upload's random key is all that guards a private photo, and its name is somebody's own.
    expect(redactPathForLog('/cdn/390696093681188864/AbC-_0123456789abcdefg/cat.webp')).toBe('/cdn/390696093681188864/[redacted]');
    expect(redactPathForLog('/cdn/390696093681188864/my\ncat.webp')).toBe('/cdn/390696093681188864/[redacted]');
    // Written wrong, it is a secret all the same.
    for (const path of ['/cdn/390696093681188864%2FAbC-_0123456789abcdefg/cat.webp', '/cdn/x/cat.webp', '/cdn/cat.webp']) expect(redactPathForLog(path)).toBe('/cdn/[redacted]');
    expect(redactPathForLog('/api/webhooks/123456789%2Fs3cretTOKENvalue')).toBe('/api/webhooks/[redacted]');
    expect(redactPathForLog('/api/v1/admin/security/words/some word')).toBe('/api/v1/admin/security/words/[redacted]');
    expect(redactPathForLog('/api/v1/admin/security/words')).toBe('/api/v1/admin/security/words');
    // With the address of a phone go its notifications, and a code lets anyone in.
    expect(redactPathForLog('/api/v1/users/@me/device-tokens/a1b2c3')).toBe('/api/v1/users/@me/device-tokens/[redacted]');
    expect(redactPathForLog('/api/v1/users/@me/device-tokens')).toBe('/api/v1/users/@me/device-tokens');
    expect(redactPathForLog('/api/v1/invites/aBcD1234')).toBe('/api/v1/invites/[redacted]');
    expect(redactPathForLog('/api/v1/channels/5/messages')).toBe('/api/v1/channels/5/messages');
    // An address that was put together with a slash too many leads nowhere, and its secret is a real one.
    expect(redactPathForLog('//api/webhooks/1/tok')).toBe('//api/webhooks/1/[redacted]');
    expect(redactPathForLog('/api//webhooks//1//tok')).toBe('/api//webhooks//1//[redacted]');
    expect(redactPathForLog('//cdn/5/key/cat.webp')).toBe('//cdn/5/[redacted]');
    expect(redactPathForLog('/api/v1//invites/aBcD1234')).toBe('/api/v1//invites/[redacted]');
    // So does one from a library that puts a version into it.
    const key = 'aBcD-_0123456789aBcD0123456789aB';
    for (const start of ['/api/v10/webhooks/1/', '/api/v1/webhooks/1/', '/webhooks/1/', '/api/v1//Webhooks//1//']) {
      expect(redactPathForLog(start + key)).toBe(`${start}[redacted]`);
    }
    expect(redactPathForLog('/api/v1/webhooks/1/avatar')).toBe('/api/v1/webhooks/1/avatar');
  });

  it('never writes the token of a real webhook execute request to the log', async () => {
    // The real execute router: an invalid body fails validation before any
    // DB work, which still produces an access-log line (at warn, for a 4xx).
    const app = new Hono();
    app.use('*', requestId);
    app.use('*', accessLog);
    app.route('/api/webhooks', webhooksExecuteRouter);
    app.onError(errorHandler);

    const lines: unknown[] = [];
    for (const level of ['info', 'warn', 'error'] as const) {
      vi.spyOn(log, level).mockImplementation((...args: unknown[]) => {
        lines.push(args);
      });
    }

    const token = 'abcDEF0123456789secretTOKEN';
    const res = await app.request(`/api/webhooks/123456789012345678/${token}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ not_a_field: true }),
    });
    expect(res.status).toBe(400);

    const http = lines.filter((l) => (l as unknown[])[0] === 'http');
    expect(http).toHaveLength(1);
    expect((http[0] as [string, { path: string }])[1].path).toBe(
      '/api/webhooks/123456789012345678/[redacted]',
    );
    expect(JSON.stringify(lines)).not.toContain(token);
  });
});
