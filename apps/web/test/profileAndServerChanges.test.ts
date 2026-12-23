import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Channel, Guild, GuildMember, Message, PublicUser, Role } from '@zekktris/client';
import { appStateReducer, initialAppState } from '../src/state/AppState';
import { ourselvesFromUpdate, userFromUpdate } from '../src/lib/userUpdate';

// Somebody changes their pictures or name, or a server's: what everybody
// else's app makes of it.

const neo = {
  id: '1',
  username: 'neo',
  displayName: 'Neo',
  avatarUrl: '/cdn/1/a/avatar.webp',
  bannerUrl: '/cdn/2/a/banner.webp',
  status: 'online',
  customStatus: 'there is no spoon',
  customStatusEmoji: '🥄',
  isBot: true,
  tagLabel: 'ZION',
} as PublicUser;

const wire = {
  id: '1',
  username: 'neo',
  display_name: 'Neo',
  avatar_url: '/cdn/3/b/avatar.webp',
  banner_url: '/cdn/4/b/banner.webp',
  custom_status: null,
  custom_status_emoji: null,
  custom_status_expires_at: null,
  status: 'online' as const,
};

const state = {
  ...initialAppState,
  usersById: { '1': neo },
  membersByGuild: { g: [{ guildId: 'g', userId: '1', roleIds: [], user: neo } as unknown as GuildMember] },
};
const replace = (user: PublicUser) => appStateReducer(state, { type: 'USER_REPLACE', user });

describe('a changed profile', () => {
  it('brings the new pictures and status, and keeps what isn’t told', () => {
    const next = replace(userFromUpdate(wire));
    const expected = {
      ...neo,
      avatarUrl: wire.avatar_url,
      bannerUrl: wire.banner_url,
      customStatus: null,
      customStatusEmoji: null,
      customStatusExpiresAt: null,
    };
    expect(next.usersById['1']).toEqual(expected);
    expect(next.membersByGuild.g![0]!.user).toEqual(expected);
  });

  it('from an older server doesn’t take the banner away', () => {
    const { banner_url: _b, custom_status_emoji: _e, custom_status_expires_at: _x, ...old } = wire;
    expect(replace(userFromUpdate(old)).usersById['1']).toMatchObject({
      avatarUrl: wire.avatar_url,
      bannerUrl: neo.bannerUrl,
      customStatusEmoji: '🥄',
    });
  });

  it('reaches every copy of the person that something is drawn from', () => {
    const smith = { id: '2', username: 'smith', displayName: 'Smith', avatarUrl: '/cdn/9/z/avatar.webp', status: 'online' } as PublicUser;
    const chat = {
      ...state,
      messagesByChannel: { d: [neo, smith].map((author, i) => ({ id: String(i), author }) as Message) },
      dmChannels: [neo, smith].map((r) => ({ id: `dm ${r.id}`, type: 'dm', recipients: [r] }) as unknown as Channel),
      relationships: [neo, smith].map((user) => ({ type: 'friend' as const, createdAt: '', user })),
    };
    const change = { type: 'USER_REPLACE' as const, user: userFromUpdate({ ...wire, display_name: 'The One', status: 'offline' }) };
    const next = appStateReducer(chat, change);
    const copies = [next.messagesByChannel.d![0]!.author, next.dmChannels[0]!.recipients![0], next.relationships[0]!.user];
    for (const copy of copies) {
      expect(copy).toMatchObject({ avatarUrl: wire.avatar_url, displayName: 'The One', tagLabel: 'ZION' });
      expect(copy!.status).toBe('online'); // PRESENCE_UPDATE's business
    }
    // Nobody else is drawn again, and nobody at all when it comes twice.
    expect(next.messagesByChannel.d![1]).toBe(chat.messagesByChannel.d![1]);
    expect(next.dmChannels[1]).toBe(chat.dmChannels[1]);
    expect(next.relationships[1]).toBe(chat.relationships[1]);
    expect(appStateReducer(next, change)).toBe(next);
  });

  it('of our own, made elsewhere, is taken over, but not the status that others see', () => {
    const pictures = { avatarUrl: wire.avatar_url, bannerUrl: wire.banner_url };
    expect(ourselvesFromUpdate(wire)).toEqual({ username: 'neo', displayName: 'Neo', ...pictures });
    expect(ourselvesFromUpdate({ ...wire, bio: null })).toMatchObject({ bio: null });
  });

  it('that says nothing new draws nothing again', () => {
    expect(replace({ ...neo })).toBe(state);
    expect(replace({ id: '1', username: 'neo', displayName: 'Neo' } as PublicUser)).toBe(state);
  });
});

describe('a changed server', () => {
  it('shows its new pictures and name in place', () => {
    const guild = { id: 'g', name: 'Old', bannerUrl: 'a', iconUrl: 'b' } as Guild;
    const one = appStateReducer(state, { type: 'GUILD_UPSERT', guild });
    const two = appStateReducer(one, { type: 'GUILD_UPSERT', guild: { ...guild, name: 'New', bannerUrl: 'c' } });
    expect([two.guildIds, two.guildsById.g!.name, two.guildsById.g!.bannerUrl]).toEqual([['g'], 'New', 'c']);
  });

  it('gains and loses roles', () => {
    const role = (id: string) => ({ id, guildId: 'g', name: id }) as Role;
    let s = appStateReducer(state, { type: 'ROLES_SET', guildId: 'g', roles: [role('a')] });
    s = appStateReducer(s, { type: 'ROLE_UPSERT', guildId: 'g', role: role('b') });
    expect(s.rolesByGuild.g!.map((r) => r.id)).toEqual(['a', 'b']);
    s = appStateReducer(s, { type: 'ROLE_REMOVE', guildId: 'g', roleId: 'a' });
    expect(s.rolesByGuild.g!.map((r) => r.id)).toEqual(['b']);
    expect(appStateReducer(s, { type: 'ROLE_REMOVE', guildId: 'g', roleId: 'a' })).toBe(s);
    expect(appStateReducer(s, { type: 'ROLE_REMOVE', guildId: 'elsewhere', roleId: 'b' })).toBe(s);
  });
});

describe('every event the server sends', () => {
  it('has somebody in this app who listens', () => {
    const dir = new URL('../src/', import.meta.url);
    const names = (path: URL) => {
      const code = readFileSync(path, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
      return [...code.matchAll(/GatewayEvent\.([A-Z_]+)/g)].map((m) => m[1]!);
    };
    const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => /\.tsx?$/.test(f));
    const heard = new Set(files.flatMap((f) => names(new URL(f, dir))));
    const sent = [...new Set(names(new URL('../../api/src/gateway/dispatch.ts', import.meta.url)))];
    expect(sent.length).toBeGreaterThan(30);
    expect(sent.filter((name) => !heard.has(name))).toEqual([]);
  });
});
