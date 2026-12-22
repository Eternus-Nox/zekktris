import { describe, it, expect } from 'vitest';
import {
  Permissions as P,
  ALL_PERMISSIONS,
  computeBasePermissions,
  computeChannelPermissions,
  hasPermission,
  type ResolvableOverride,
  type ResolvableRole,
  type ResolveChannelInput,
} from '@zekktris/shared/permissions';

// The channel resolver's implicit deny: a member who can't VIEW a channel
// holds no permissions in it (Discord's rule). Before it, a moderator kept
// out of a private channel still had MANAGE_ROLES / MANAGE_CHANNELS there and
// could rewrite its overrides to let themselves in.

const everyone = (permissions: bigint): ResolvableRole => ({ position: 0, permissions });
const role = (permissions: bigint, position = 1): ResolvableRole => ({ position, permissions });
const deny = (bits: bigint): ResolvableOverride => ({ allow: 0n, deny: bits });
const allow = (bits: bigint): ResolvableOverride => ({ allow: bits, deny: 0n });

const MOD = P.MANAGE_ROLES | P.MANAGE_CHANNELS | P.MANAGE_WEBHOOKS;
const DEFAULTS = P.VIEW_CHANNEL | P.READ_MESSAGE_HISTORY | P.SEND_MESSAGES | P.CREATE_INVITE;

describe('computeChannelPermissions: implicit VIEW_CHANNEL deny', () => {
  const moderator = { isOwner: false, everyoneRole: everyone(DEFAULTS), memberRoles: [role(MOD)] };

  it('a channel @everyone VIEW deny leaves a moderator with nothing in the channel', () => {
    expect(computeChannelPermissions({ ...moderator, everyoneOverride: deny(P.VIEW_CHANNEL) })).toBe(0n);
  });

  it('so does a VIEW deny inherited from the category, or a role / member deny', () => {
    expect(computeChannelPermissions({ ...moderator, categoryEveryoneOverride: deny(P.VIEW_CHANNEL) })).toBe(0n);
    expect(computeChannelPermissions({ ...moderator, roleOverrides: [deny(P.VIEW_CHANNEL)] })).toBe(0n);
    expect(computeChannelPermissions({ ...moderator, memberOverride: deny(P.VIEW_CHANNEL) })).toBe(0n);
  });

  it('a base without VIEW_CHANNEL and no allow gives nothing either', () => {
    expect(
      computeChannelPermissions({ isOwner: false, everyoneRole: everyone(P.SEND_MESSAGES), memberRoles: [role(MOD)] }),
    ).toBe(0n);
  });

  it('a VIEW allow that re-opens the channel keeps every other permission', () => {
    const perms = computeChannelPermissions({
      ...moderator,
      categoryEveryoneOverride: deny(P.VIEW_CHANNEL),
      memberOverride: allow(P.VIEW_CHANNEL),
    });
    expect(perms).toBe(DEFAULTS | MOD);
  });

  it('judges "can view" the way callers do, so an ADMINISTRATOR allow in an override still counts', () => {
    // Only an owner or admin can write that bit into an override (the grant
    // check), and hasPermission has always read it as every permission.
    const input = {
      ...moderator,
      categoryEveryoneOverride: deny(P.VIEW_CHANNEL),
      roleOverrides: [allow(P.ADMINISTRATOR)],
    };
    const perms = computeChannelPermissions(input);
    expect(hasPermission(perms, P.VIEW_CHANNEL)).toBe(true);
    expect(perms).toBe(previousResolver(input));
  });

  it('owner and ADMINISTRATOR still bypass a VIEW deny', () => {
    expect(
      computeChannelPermissions({ ...moderator, isOwner: true, everyoneOverride: deny(P.VIEW_CHANNEL) }),
    ).toBe(ALL_PERMISSIONS);
    expect(
      computeChannelPermissions({
        isOwner: false,
        everyoneRole: everyone(DEFAULTS),
        memberRoles: [role(P.ADMINISTRATOR)],
        everyoneOverride: deny(P.VIEW_CHANNEL),
        memberOverride: deny(P.VIEW_CHANNEL),
      }),
    ).toBe(ALL_PERMISSIONS);
  });
});

/** The resolver as it was before the implicit deny, kept here as the
 *  reference: any channel the member CAN view must resolve exactly as before. */
function previousResolver(input: ResolveChannelInput): bigint {
  if (input.isOwner) return ALL_PERMISSIONS;
  let perms = computeBasePermissions(input);
  if ((perms & P.ADMINISTRATOR) === P.ADMINISTRATOR) return ALL_PERMISSIONS;
  const tier = (
    e: ResolvableOverride | null | undefined,
    roles: readonly ResolvableOverride[] | undefined,
    m: ResolvableOverride | null | undefined,
  ) => {
    if (e) perms = (perms & ~e.deny) | e.allow;
    if (roles && roles.length > 0) {
      let a = 0n;
      let d = 0n;
      for (const r of roles) {
        a |= r.allow;
        d |= r.deny;
      }
      perms = (perms & ~d) | a;
    }
    if (m) perms = (perms & ~m.deny) | m.allow;
  };
  tier(input.categoryEveryoneOverride, input.categoryRoleOverrides, input.categoryMemberOverride);
  tier(input.everyoneOverride, input.roleOverrides, input.memberOverride);
  return perms;
}

/** Small seeded PRNG (mulberry32) so the sweep is the same on every run. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('computeChannelPermissions: channels the member can view are unchanged', () => {
  it('matches the previous resolver whenever VIEW_CHANNEL survives, and is 0n otherwise', () => {
    const next = rng(20261220);
    const bits = [
      P.VIEW_CHANNEL,
      P.READ_MESSAGE_HISTORY,
      P.SEND_MESSAGES,
      P.MANAGE_MESSAGES,
      P.MANAGE_CHANNELS,
      P.MANAGE_ROLES,
      P.CREATE_INVITE,
      P.MANAGE_WEBHOOKS,
      P.CONNECT,
    ];
    const someBits = (p: number) => bits.reduce((acc, b) => (next() < p ? acc | b : acc), 0n);
    // Overrides now and then carry ADMINISTRATOR too (an admin can write it
    // through the API), the one bit that changes what hasPermission reads.
    const overrideBits = () => someBits(0.25) | (next() < 0.05 ? P.ADMINISTRATOR : 0n);
    const override = (): ResolvableOverride => ({ allow: overrideBits(), deny: overrideBits() });
    const maybe = (p: number): ResolvableOverride | null => (next() < p ? override() : null);
    const several = (): ResolvableOverride[] => Array.from({ length: Math.floor(next() * 3) }, override);

    let viewable = 0;
    let hidden = 0;
    let viewableThroughAdmin = 0;
    for (let i = 0; i < 5000; i++) {
      const input: ResolveChannelInput = {
        isOwner: next() < 0.03,
        everyoneRole: everyone(someBits(0.6)),
        memberRoles: Array.from({ length: Math.floor(next() * 3) }, (_, k) =>
          role(next() < 0.03 ? P.ADMINISTRATOR : someBits(0.3), k + 1),
        ),
        everyoneOverride: maybe(0.5),
        roleOverrides: several(),
        memberOverride: maybe(0.3),
        categoryEveryoneOverride: maybe(0.5),
        categoryRoleOverrides: several(),
        categoryMemberOverride: maybe(0.3),
      };
      const before = previousResolver(input);
      const now = computeChannelPermissions(input);
      if (hasPermission(before, P.VIEW_CHANNEL)) {
        viewable++;
        if ((before & P.VIEW_CHANNEL) === 0n) viewableThroughAdmin++;
        expect(now).toBe(before);
      } else {
        hidden++;
        expect(now).toBe(0n);
      }
    }
    // Every branch was really exercised.
    expect(viewable).toBeGreaterThan(500);
    expect(hidden).toBeGreaterThan(500);
    expect(viewableThroughAdmin).toBeGreaterThan(10);
  });
});
