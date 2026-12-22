import { describe, expect, it } from 'vitest';
import { RestClient } from '@zekktris/client';
import { syncChannelToCategory } from '../src/lib/channelOverrideSync';

// "Sync to category" used to DELETE a channel's overrides one at a time. In
// the wrong order that cut a moderator off halfway (their role's view allow
// gone, the @everyone deny still there), so the rest failed and the channel
// was left hidden from them. It is one request now, applied all or nothing.

function client(status: number, body: unknown) {
  const calls: Array<{ method: string | undefined; url: string }> = [];
  const rest = new RestClient({
    baseUrl: 'https://example.test/api/v1',
    getToken: () => 't',
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ method: init?.method, url });
      return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch,
  });
  return { rest, calls };
}

describe('syncChannelToCategory', () => {
  it('clears every override with one request', async () => {
    const { rest, calls } = client(200, { ok: true, removed: 2 });
    expect(await syncChannelToCategory(rest, '42')).toEqual({
      ok: true,
      message: 'Synced to category',
    });
    expect(calls).toEqual([
      { method: 'DELETE', url: 'https://example.test/api/v1/channels/42/permissions' },
    ]);
  });

  it("shows the server's reason when it refuses, having changed nothing", async () => {
    const { rest, calls } = client(403, {
      error: {
        code: 'FORBIDDEN',
        message: 'You cannot manage a role at or above your highest role',
      },
    });
    expect(await syncChannelToCategory(rest, '42')).toEqual({
      ok: false,
      message: 'You cannot manage a role at or above your highest role',
    });
    expect(calls).toHaveLength(1);
  });
});
