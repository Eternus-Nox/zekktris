/**
 * Whoever posts a link chooses where its name points, and the system can
 * refuse to connect there on the spot: an IPv6 address without a route, the
 * broadcast address. For https that came as an error nobody listened for, which
 * ends the process, and with it everyone's connection.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { __setResolveOverride, fetchPublic, isPrivateIp } from '../src/services/embeds';

afterEach(() => __setResolveOverride(null));

describe('a link to where the system refuses to connect at once', () => {
  it.each(['http', 'https'])('has no preview (%s), and the server goes on', async (protocol) => {
    const unheard: Error[] = [];
    const hear = (err: Error) => void unheard.push(err);
    process.on('uncaughtException', hear);
    // Nothing is sent there: a TCP connection can't be broadcast.
    __setResolveOverride(() => ({ ip: '255.255.255.255', family: 4 }));
    const page = await fetchPublic(`${protocol}://name.test/`, {
      accept: 'text/html',
      maxBytes: 1000,
      acceptContentType: () => true,
      allowPartial: true,
    });
    await new Promise((later) => setTimeout(later, 50));
    process.off('uncaughtException', hear);
    expect(page).toBeNull();
    expect(unheard).toEqual([]);
  });

  it('isn’t even tried where no website can be', () => {
    for (const ip of ['224.0.0.1', '239.255.255.250', '240.0.0.1', '255.255.255.255'])
      expect(isPrivateIp(ip)).toBe(true);
    for (const ip of ['223.255.255.254', '1.1.1.1']) expect(isPrivateIp(ip)).toBe(false);
  });
});
