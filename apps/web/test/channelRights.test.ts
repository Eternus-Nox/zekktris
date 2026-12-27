import { describe, expect, it } from 'vitest';
import type { Channel } from '@zekktris/client';
import { changesManaging, channelRights, managesAnything, mayCopyIds, mayManageChannels } from '../src/lib/channelRights';

const MESSAGES = 1n << 4n;
const CHANNELS = 1n << 10n;
const ROLES = 1n << 12n;
const WEBHOOKS = 1n << 20n;
const ALL = 17179869183n;

const channel = (type: Channel['type'], permissions?: bigint): Channel =>
  ({ id: '1', type, permissions: permissions?.toString() }) as unknown as Channel;

describe('channelRights', () => {
  it('gives nothing to someone who may only read and write', () => {
    expect(channelRights(channel('guild_text', 0b1111n), ALL)).toEqual({
      settings: false,
      permissions: false,
      webhooks: false,
      purge: false,
      edit: false,
    });
  });

  it('gives each part of the dialog to those who may change it', () => {
    expect(channelRights(channel('guild_text', CHANNELS), 0n)).toMatchObject({
      settings: true,
      permissions: false,
      webhooks: false,
      edit: true,
    });
    expect(channelRights(channel('guild_text', ROLES), 0n)).toMatchObject({
      settings: false,
      permissions: true,
      edit: true,
    });
    expect(channelRights(channel('guild_text', WEBHOOKS), 0n)).toMatchObject({ webhooks: true, edit: true });
  });

  it('does not open the dialog for a moderator who may only delete messages', () => {
    expect(channelRights(channel('guild_text', MESSAGES), 0n)).toMatchObject({ purge: true, edit: false });
  });

  it('knows webhooks and messages only in text channels', () => {
    for (const type of ['guild_voice', 'guild_stage', 'guild_forum', 'guild_link', 'guild_category'] as const) {
      expect(channelRights(channel(type, WEBHOOKS | MESSAGES), 0n)).toMatchObject({
        webhooks: false,
        purge: false,
        edit: false,
      });
    }
  });

  it('goes by what the list says of the channel, though the server as a whole would allow more', () => {
    expect(channelRights(channel('guild_text', 0n), ALL).edit).toBe(false);
  });

  it('goes by the server for a channel the list has not told of', () => {
    expect(channelRights(channel('guild_text'), CHANNELS).settings).toBe(true);
    expect(channelRights(channel('guild_text'), 0n).settings).toBe(false);
  });
});

it('lets those who manage channels in the server move them', () => {
  expect(mayManageChannels(CHANNELS)).toBe(true);
  expect(mayManageChannels(ALL ^ CHANNELS)).toBe(false);
});

describe('changesManaging', () => {
  it('is true when a managing right came or went', () => {
    expect(changesManaging('0', CHANNELS.toString())).toBe(true);
    expect(changesManaging((ROLES | 6n).toString(), '6')).toBe(true);
    expect(changesManaging('1', undefined)).toBe(true);
  });

  it('is false for a new name, colour or a right to take part', () => {
    expect(changesManaging('6', '6')).toBe(false);
    expect(changesManaging('6', '14')).toBe(false);
    expect(changesManaging('6', undefined)).toBe(false);
  });

  it('is true when the role was not known', () => {
    expect(changesManaging(undefined, '0')).toBe(true);
  });
});

it('knows whether one manages anything, if only in one channel', () => {
  const quiet = channel('guild_text', 0b1111n);
  expect(managesAnything([quiet, channel('guild_voice', MESSAGES)], ALL)).toBe(false);
  expect(managesAnything([quiet, channel('guild_text', MESSAGES)], 0n)).toBe(true);
  expect(managesAnything([quiet, channel('guild_category', ROLES)], 0n)).toBe(true);
  expect(managesAnything([], ALL)).toBe(false);
});

describe('mayCopyIds', () => {
  const server = { ownerId: 'owner' };

  it('is for the owner, administrators and admins of the instance', () => {
    expect(mayCopyIds(server, { id: 'owner' }, 0n)).toBe(true);
    expect(mayCopyIds(server, { id: 'x' }, 1n)).toBe(true);
    expect(mayCopyIds(server, { id: 'x', isAdmin: true }, 0n)).toBe(true);
  });

  it('is not for others, however much they may manage', () => {
    expect(mayCopyIds(server, { id: 'x' }, ALL & ~1n)).toBe(false);
    expect(mayCopyIds(server, { id: 'x', isAdmin: false }, 0n)).toBe(false);
  });

  it('waits until server and person are known', () => {
    expect(mayCopyIds(undefined, { id: 'x', isAdmin: true }, 1n)).toBe(false);
    expect(mayCopyIds(server, null, 1n)).toBe(false);
  });
});
