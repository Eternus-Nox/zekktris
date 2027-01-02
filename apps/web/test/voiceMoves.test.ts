import { describe, expect, it } from 'vitest';
import { followsMove } from '../src/lib/voiceMoves';

const DMS = [{ id: '7' }, { id: '8' }];

describe('being moved to another call', () => {
  it('goes along within servers, also into a channel that we can\'t see', () => {
    expect(followsMove('1', '2', DMS)).toBe(true);
    expect(followsMove('1', '999', [])).toBe(true);
  });

  it('stays in a private call, whatever is said', () => {
    expect(followsMove('7', '1', DMS)).toBe(false);
    expect(followsMove('7', '8', DMS)).toBe(false);
  });

  it('is never put into a private call', () => {
    expect(followsMove('1', '8', DMS)).toBe(false);
  });
});
