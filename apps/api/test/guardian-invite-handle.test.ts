import { describe, it, expect } from 'vitest';
import { isSnowflake } from '@zekktris/shared/snowflake';
import { guardianInviteHandle } from '../src/services/supervision';

// The id a child's /family/me shows for a guardian invite in place of the
// guardian's user id. Clients cancel the invite by sending it back to
// DELETE /family/links/:otherId, whose param must be a snowflake.
describe('guardianInviteHandle', () => {
  const child = 290000000000000001n;
  const parent = 290000000000000002n;

  it('is always a valid snowflake string', () => {
    for (let i = 0n; i < 500n; i++) {
      const handle = guardianInviteHandle(child + i, parent - i);
      expect(isSnowflake(handle)).toBe(true);
      expect(handle).toBe(BigInt(handle).toString()); // no leading zeros to trip a re-parse
    }
  });

  it('is stable for one child and guardian', () => {
    expect(guardianInviteHandle(child, parent)).toBe(guardianInviteHandle(child, parent));
  });

  it("doesn't carry the guardian's id, and differs per child and per guardian", () => {
    const handle = guardianInviteHandle(child, parent);
    expect(handle).not.toBe(parent.toString());
    expect(handle).not.toContain(parent.toString());
    expect(guardianInviteHandle(child + 1n, parent)).not.toBe(handle);
    expect(guardianInviteHandle(child, parent + 1n)).not.toBe(handle);
    // Swapping the two ids gives a different handle too.
    expect(guardianInviteHandle(parent, child)).not.toBe(handle);
  });
});
