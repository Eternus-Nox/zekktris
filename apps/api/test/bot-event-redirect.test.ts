import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { postEventToBot } from '../src/services/bots';

// The SSRF guard refuses loopback callbacks, and this test's bot endpoint is a
// local HTTPS server, so let only that check through. What's under test is
// that a redirect from the bot's (validated, pinned) host is never followed:
// following it is how a bot owner steered the signed POST at internal hosts.
vi.mock('../src/services/embeds', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/services/embeds')>()),
  isPrivateIp: () => false,
}));
// The tests' name for this machine, which no DNS server need know.
vi.mock('../src/lib/resolveHost', () => ({
  resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
}));

function hasOpenssl(): boolean {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.runIf(hasOpenssl())('bot event delivery never follows redirects', () => {
  let bot: HttpsServer;
  let internal: HttpServer;
  let botPort = 0;
  let internalPort = 0;
  let certDir = '';
  const botHits: string[] = [];
  const internalHits: Array<{ method: string; url: string; body: string }> = [];
  const prevTls = process.env.NODE_TLS_REJECT_UNAUTHORIZED;

  beforeAll(async () => {
    // Throwaway self-signed cert: event callbacks must be https.
    certDir = mkdtempSync(join(tmpdir(), 'zk-bot-redirect-'));
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
        '-subj', '/CN=localhost',
        '-keyout', join(certDir, 'key.pem'),
        '-out', join(certDir, 'cert.pem'),
      ],
      { stdio: 'ignore' },
    );
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

    // Stands in for an internal service (Docker gateway, metadata endpoint…).
    internal = createHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        internalHits.push({ method: req.method ?? '', url: req.url ?? '', body });
        res.writeHead(200).end('internal');
      });
    });
    await new Promise<void>((r) => internal.listen(0, '127.0.0.1', r));
    internalPort = (internal.address() as AddressInfo).port;

    bot = createHttpsServer(
      { key: readFileSync(join(certDir, 'key.pem')), cert: readFileSync(join(certDir, 'cert.pem')) },
      (req, res) => {
        req.resume();
        req.on('end', () => {
          const path = req.url ?? '/';
          botHits.push(path);
          const toInternal = `http://127.0.0.1:${internalPort}/admin`;
          if (path === '/307') res.writeHead(307, { location: toInternal }).end();
          else if (path === '/308') res.writeHead(308, { location: toInternal }).end();
          else if (path === '/302') res.writeHead(302, { location: toInternal }).end();
          else if (path === '/301-same-host') res.writeHead(301, { location: '/ok' }).end();
          else if (path === '/ok') res.writeHead(204).end();
          else res.writeHead(500).end('nope');
        });
      },
    );
    await new Promise<void>((r) => bot.listen(0, '127.0.0.1', r));
    botPort = (bot.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((r) => bot.close(() => r()));
    await new Promise<void>((r) => internal.close(() => r()));
    if (prevTls === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
    else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prevTls;
    rmSync(certDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    botHits.length = 0;
    internalHits.length = 0;
  });

  const event = { type: 'message.create', message: { id: '1', content: 'secret text' } };
  const deliver = (path: string) => postEventToBot(`https://localhost:${botPort}${path}`, 'zkbsec_test', event);

  it('delivers to a 2xx callback', async () => {
    expect(await deliver('/ok')).toBe(true);
    expect(botHits).toEqual(['/ok']);
  });

  for (const status of ['307', '308', '302']) {
    it(`treats a ${status} to an internal address as a failed delivery and sends nothing there`, async () => {
      expect(await deliver(`/${status}`)).toBe(false);
      expect(botHits).toEqual([`/${status}`]);
      expect(internalHits).toEqual([]);
    });
  }

  it('does not follow a redirect even back to the same host', async () => {
    expect(await deliver('/301-same-host')).toBe(false);
    expect(botHits).toEqual(['/301-same-host']);
  });

  it('reports a non-2xx answer as a failed delivery', async () => {
    expect(await deliver('/error')).toBe(false);
  });
});
