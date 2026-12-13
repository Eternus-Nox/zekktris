/**
 * The collapse id reaches Apple: sendToUserApns and sendToUsersApns put
 * `apns-collapse-id` on the request for every 'ios' token, so a message
 * pushed twice is one notification on the iPhone, not two.
 *
 * HTTP/2 is replaced by a fake that records each request and answers 200, and
 * APNs is configured through a mocked env module (never process.env, which
 * would outlive this file in the worker and point other files at Apple). The
 * key is a throwaway P-256 key generated here.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from 'vitest';
import { db, schema } from '../src/db';
import { nextSnowflake } from '../src/snowflake';
import { sendToUserApns, sendToUsersApns } from '../src/services/apns';
import { createUser, cleanupAll } from './seed';
import { probeDb, closeDb } from './db-available';

const fake = vi.hoisted(() => ({
  requests: [] as Array<{ headers: Record<string, string>; body: string }>,
}));

vi.mock('node:http2', async () => {
  const { EventEmitter } = await import('node:events');
  function connect(): unknown {
    const session = Object.assign(new EventEmitter(), {
      closed: false,
      destroyed: false,
      request(headers: Record<string, string>) {
        const req = Object.assign(new EventEmitter(), {
          setEncoding: () => req,
          setTimeout: () => req,
          close: () => undefined,
          end(body: string) {
            fake.requests.push({ headers, body });
            setImmediate(() => {
              req.emit('response', { ':status': 200 });
              req.emit('end');
            });
          },
        });
        return req;
      },
    });
    return session;
  }
  return { default: { connect }, connect };
});

vi.mock('../src/env', async (orig) => {
  const mod = await orig<typeof import('../src/env')>();
  const { generateKeyPairSync } = await import('node:crypto');
  const { privateKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  return {
    ...mod,
    env: {
      ...mod.env,
      APNS_KEY_P8: privateKey,
      APNS_KEY_P8_FILE: undefined,
      APNS_KEY_ID: 'TESTKEY123',
      APNS_TEAM_ID: 'TESTTEAM12',
      APNS_BUNDLE_ID: 'com.example.collapse-test',
      APNS_PRODUCTION: false,
    },
  };
});

const dbReady = await probeDb();
if (!dbReady) {
  // eslint-disable-next-line no-console
  console.warn('[integration] skipping apns-collapse-fanout tests — no database reachable');
}

function hexToken(): string {
  return Array.from({ length: 64 }, () => '0123456789abcdef'[Math.floor(Math.random() * 16)]).join('');
}

async function addToken(userId: bigint, platform: 'ios' | 'ios_voip' | 'android'): Promise<string> {
  const token = hexToken();
  await db.insert(schema.apnsDeviceTokens).values({ id: nextSnowflake(), userId, token, platform });
  return token;
}

const tokenOf = (r: { headers: Record<string, string> }) => r.headers[':path']!.replace('/3/device/', '');

describe.skipIf(!dbReady)('APNs fan-out sends the collapse id to Apple', () => {
  afterAll(async () => {
    await cleanupAll();
    await closeDb();
  });

  beforeEach(() => {
    fake.requests.length = 0;
  });

  it('sendToUserApns: every alert token gets it, the PushKit token gets nothing', async () => {
    const userId = await createUser();
    const phone = await addToken(userId, 'ios');
    const ipad = await addToken(userId, 'ios');
    const voip = await addToken(userId, 'ios_voip');

    const delivered = await sendToUserApns(userId, {
      title: 'Alex',
      body: 'hello',
      collapseId: 'msg-1234567890',
    });

    expect(delivered).toBe(2);
    expect(fake.requests.map(tokenOf).sort()).toEqual([phone, ipad].sort());
    expect(fake.requests.map(tokenOf)).not.toContain(voip);
    for (const r of fake.requests) {
      expect(r.headers['apns-collapse-id']).toBe('msg-1234567890');
      expect(r.headers['apns-topic']).toBe('com.example.collapse-test');
      expect(r.headers['apns-push-type']).toBe('alert');
    }
  });

  it('sendToUserApns: no header without a collapse id, or with one over 64 bytes', async () => {
    const userId = await createUser();
    await addToken(userId, 'ios');

    await sendToUserApns(userId, { title: 'Alex', body: 'no id' });
    await sendToUserApns(userId, { title: 'Alex', body: 'long id', collapseId: 'x'.repeat(65) });

    expect(fake.requests).toHaveLength(2);
    for (const r of fake.requests) expect('apns-collapse-id' in r.headers).toBe(false);
  });

  it('sendToUsersApns: each user gets their own payload\'s collapse id on all their tokens', async () => {
    const a = await createUser();
    const b = await createUser();
    const aTokens = [await addToken(a, 'ios'), await addToken(a, 'ios')];
    const bToken = await addToken(b, 'ios');
    await addToken(b, 'ios_voip');

    const delivered = await sendToUsersApns([a, b], (userId) => ({
      title: 'Server',
      body: '@everyone hi',
      collapseId: `msg-${userId === a ? 'A' : 'B'}`,
    }));

    expect(delivered).toBe(3);
    const byToken = new Map(fake.requests.map((r) => [tokenOf(r), r.headers['apns-collapse-id']]));
    expect(byToken.size).toBe(3);
    for (const t of aTokens) expect(byToken.get(t)).toBe('msg-A');
    expect(byToken.get(bToken)).toBe('msg-B');
  });
});
