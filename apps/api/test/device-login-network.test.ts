/**
 * "Same network" is the one thing on the approval screen that a thief far away
 * can't make true, so it must not be true for just anybody.
 */
import { expect, it } from 'vitest';
import { sameNetwork } from '../src/auth/device-login-store';

it.each([
  ['203.0.113.7', '203.0.113.200', true],
  ['203.0.113.7', '203.0.114.7', false],
  ['2001:db8:1:2::1', '2001:0DB8:1:ffff::', true],
  ['2001:db8:1::', '2001:db8:2::', false],
  // Wrapped by a proxy.
  ['::ffff:203.0.113.7', '::ffff:198.51.100.7', false],
  ['::ffff:203.0.113.7', '::FFFF:203.0.113.8', true],
  ['::ffff:203.0.113.7', '203.0.113.7', true],
  ['203.0.113.7', null, false],
])('%s and %s: %s', (one, other, same) => {
  expect(sameNetwork(one, other)).toBe(same);
  expect(sameNetwork(other, one)).toBe(same);
});
