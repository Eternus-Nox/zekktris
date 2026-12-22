import { describe, expect, it } from 'vitest';
import { serverBarChange } from '../src/lib/serverBar';

const games = { id: 'fldr_games', name: 'Games', color: null, guildIds: ['1', '2'] };

describe('serverBarChange', () => {
  it('is what differs, and nothing for the echo of our own change', () => {
    const have = { guildOrder: ['1', '2'], guildFolders: [games] };
    expect(serverBarChange(have, { guildFolders: [{ ...games }] })).toBeNull();
    expect(serverBarChange(have, { guildOrder: ['1', '2'] })).toBeNull();
    expect(serverBarChange(have, { guildOrder: ['2', '1'], guildFolders: [games] })).toEqual({ guildOrder: ['2', '1'] });
    expect(serverBarChange(have, { guildFolders: [] })).toEqual({ guildFolders: [] });
  });

  it('takes an order or a folder list that is missing as "no word on it"', () => {
    expect(serverBarChange({ guildOrder: ['1'], guildFolders: [games] }, undefined)).toBeNull();
    expect(serverBarChange({ guildOrder: ['1'] }, { guildOrder: null })).toBeNull();
    expect(serverBarChange({}, { guildOrder: null, guildFolders: [] })).toBeNull();
  });
});
