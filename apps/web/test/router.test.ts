import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { match } from '../src/lib/router';

describe('match', () => {
  it('finds the parts a path names', () => {
    expect(match('/invite/:code', '/invite/aB3')).toEqual({ code: 'aB3' });
    expect(match('/channels/:guildId/:channelId/:messageId', '/channels/@me/12/34')).toEqual({
      guildId: '@me',
      channelId: '12',
      messageId: '34',
    });
    expect(match('/channels/:guildId', '/channels/@me/12')).toBeNull();
    expect(match('/channels/:guildId/:channelId', '/channels/@me')).toBeNull();
  });

  it('takes the root, any case and a slash at the end', () => {
    expect(match('/', '/')).toEqual({});
    expect(match('/', '')).toEqual({});
    expect(match('/login', '/Login/')).toEqual({});
    expect(match('/login', '/login/device')).toBeNull();
    expect(match('/login', '/logins')).toBeNull();
    expect(match('*', '/whatever/it/is')).toEqual({});
  });

  it('decodes, and leaves alone what cannot be decoded', () => {
    expect(match('/invite/:code', '/invite/a%20b')).toEqual({ code: 'a b' });
    expect(match('/invite/:code', '/invite/%E0%A4%A')).toEqual({ code: '%E0%A4%A' });
    // An escaped slash belongs to the part it is in.
    expect(match('/invite/:code', '/invite/a%2Fb')).toEqual({ code: 'a/b' });
    expect(match('/invite/:code', '/invite/')).toBeNull();
    expect(match('/channels/:guildId/:channelId', '/channels//12')).toBeNull();
  });
});

describe('navigate', () => {
  const steps: Array<{ how: string; url: string; state: unknown }> = [];
  beforeEach(() => {
    vi.resetModules();
    steps.length = 0;
    const history = {
      state: null as unknown,
      pushState: (state: unknown, _: string, url: string) => step('push', state, url),
      replaceState: (state: unknown, _: string, url: string) => step('replace', state, url),
    };
    function step(how: string, state: unknown, url: string) {
      history.state = state;
      steps.push({ how, url, state });
    }
    vi.stubGlobal('window', {
      location: { origin: 'https://chat.example', pathname: '/login', search: '?next=%2Fadmin', hash: '' },
      history,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('goes there, with a key of its own for every step', async () => {
    const { navigate, place } = await import('../src/lib/router');
    expect(place()).toEqual({ pathname: '/login', search: '?next=%2Fadmin', hash: '', key: 'default', state: null });
    navigate('/channels/@me/12?autojoin=1#m-3', { state: { replyJump: true } });
    const first = place();
    expect(first).toMatchObject({ pathname: '/channels/@me/12', search: '?autojoin=1', hash: '#m-3', state: { replyJump: true } });
    navigate('/channels/@me/12', { replace: true });
    navigate('/channels/@me/12');
    expect(new Set([first.key, place().key, (steps[1]!.state as { key: string }).key]).size).toBe(3);
    expect(steps.map((s) => [s.how, s.url])).toEqual([
      ['push', '/channels/@me/12?autojoin=1#m-3'],
      ['replace', '/channels/@me/12'],
      ['push', '/channels/@me/12'],
    ]);
  });

  it('never leaves the app', async () => {
    const { navigate, place } = await import('../src/lib/router');
    for (const to of ['https://evil.example/', '//evil.example', '/\\evil.example', 'javascript:alert(1)', 'data:text/html,x']) {
      expect(() => navigate(to), to).toThrow('not part of the app');
    }
    expect(steps).toEqual([]);
    expect(place().pathname).toBe('/login');
  });

  it('takes the address in a link only if it is one of ours', async () => {
    const { ownAddress } = await import('../src/lib/router');
    expect(ownAddress('/invite/aB3?x=1#y')).toBe('/invite/aB3?x=1#y');
    expect(ownAddress('https://chat.example/settings')).toBe('/settings');
    for (const to of [null, '//evil.example', '/\\evil.example', '\\\\evil.example', '/\t/evil.example', 'javascript:alert(1)', 'http://chat.example/']) {
      expect(ownAddress(to), String(to)).toBe('/');
    }
    // On our site, but its path alone would lead to another one.
    for (const to of ['/.//evil.example', '/x/..//evil.example', 'https://chat.example//evil.example', 'blob:https://chat.example//evil.example']) {
      expect(ownAddress(to), to).toBe('/');
    }
  });

  it('changes the screen even when the browser allows no more steps', async () => {
    const { navigate, place } = await import('../src/lib/router');
    window.history.pushState = () => {
      throw new Error('SecurityError');
    };
    navigate('/friends');
    expect(place().pathname).toBe('/friends');
  });
});
