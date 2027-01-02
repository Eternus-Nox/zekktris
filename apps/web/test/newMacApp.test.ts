import { beforeEach, describe, expect, it, vi } from 'vitest';
import { askInAWeek, findNewMacApp } from '../src/lib/newMacApp';

const OLD_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 zekktris-desktop/1.0.6 Chrome/126.0.6478.234 Electron/31.7.7 Safari/537.36';
const NEW_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) zekktris-desktop/2.0.0';
const OLD_WINDOWS = OLD_MAC.replace('Macintosh; Intel Mac OS X 10_15_7', 'Windows NT 10.0; Win64; x64');

const signed = (text: object) => ({ signature: '00', text: JSON.stringify(text) });
const BOTH = signed({ version: '2.0.0', share: 100, mac: { file: 'Zekktris-2.0.0.zip' }, windows: { file: 'Zekktris-2.0.0.exe' } });

let asked: string[];
const has = (answer: () => Response) =>
  vi.stubGlobal('fetch', async (address: string) => {
    asked.push(address);
    return answer();
  });
const sits = (userAgent: string) => vi.stubGlobal('navigator', { userAgent });

beforeEach(() => {
  vi.useRealTimers();
  asked = [];
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, value) });
  sits(OLD_MAC);
  has(() => Response.json(BOTH));
});

describe('the new app for the Mac', () => {
  it('is named to people with the old one', async () => {
    expect(await findNewMacApp()).toBe('/desktop/updates/Zekktris.dmg?version=2.0.0');
  });

  it('is nothing for anybody else, and then nobody asks the server', async () => {
    for (const userAgent of [NEW_MAC, OLD_WINDOWS, NEW_MAC.replace(' zekktris-desktop/2.0.0', ' Safari/605.1.15')]) {
      sits(userAgent);
      expect(await findNewMacApp()).toBeNull();
    }
    expect(asked).toEqual([]);
  });

  it('is not named before the server has it', async () => {
    const answers = [
      () => new Response('not found', { status: 404 }),
      // A server without such a folder answers every address with the website.
      () => new Response('<!doctype html>'),
      () => Response.json({}),
      () => Response.json(signed({ version: '2.0.0', share: 100, windows: { file: 'Zekktris-2.0.0.exe' } })),
      // Stopped for everybody.
      () => Response.json(signed({ version: '2.0.0', share: 0, mac: { file: 'Zekktris-2.0.0.zip' } })),
      () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    for (const answer of answers) {
      has(answer);
      expect(await findNewMacApp()).toBeNull();
    }
    expect(asked).toHaveLength(answers.length);
  });

  it('comes back a week after somebody said "not now"', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    askInAWeek();
    expect(await findNewMacApp()).toBeNull();
    vi.setSystemTime(1_000_000 + 7 * 24 * 60 * 60 * 1000);
    expect(await findNewMacApp()).not.toBeNull();
  });
});
