/**
 * A device-login grant carries the session that approved it, so the poll
 * route can refuse to mint a session once that one is gone (a password reset
 * or log out everywhere between approval and collection). Store level; the
 * memory backend (no REDIS_URL in the test env).
 */
import { describe, it, expect } from 'vitest';
import { deviceLoginStore } from '../src/auth/device-login-store';

const input = {
  declaredName: 'Test device',
  userAgent: 'vitest',
  platform: 'web' as const,
  ipAddress: '203.0.113.7',
  locale: 'en',
};

describe('device-login approver session', () => {
  it('an approval hands the poll the approving session', async () => {
    const { userCode, deviceCode } = await deviceLoginStore.start(input);
    const decision = await deviceLoginStore.decide(userCode, { userId: '123', sessionId: '456' });
    expect(decision.result).toBe('claimed');
    expect(await deviceLoginStore.poll(deviceCode)).toEqual({
      status: 'approved',
      userId: '123',
      approverSessionId: '456',
    });
    // Single-use.
    expect((await deviceLoginStore.poll(deviceCode)).status).toBe('expired');
  });

  it('a denial carries no approver', async () => {
    const { userCode, deviceCode } = await deviceLoginStore.start(input);
    expect((await deviceLoginStore.decide(userCode, null)).result).toBe('claimed');
    expect(await deviceLoginStore.poll(deviceCode)).toEqual({ status: 'denied' });
  });

  it('a second decision is told it came too late', async () => {
    const { userCode } = await deviceLoginStore.start(input);
    await deviceLoginStore.decide(userCode, { userId: '1', sessionId: '2' });
    expect((await deviceLoginStore.decide(userCode, { userId: '3', sessionId: '4' })).result).toBe(
      'already',
    );
  });
});
