/**
 * POST to an address someone else chose
 * -------------------------------------
 * A Web Push endpoint is a URL the subscriber hands over, a bot's callback one
 * its owner does. Neither may steer the server at anything, or hold it up:
 *  - https only, and only public addresses. The check runs on the addresses a
 *    connection is then made to, so a name that answers differently the second
 *    time doesn't get past it.
 *  - no redirects: they would lead past that check.
 *  - a deadline on the whole exchange that ends it, however slowly the other
 *    side feeds it. (An idle timeout alone never fires on a trickle.)
 *
 * Connections are kept per host, so a fan-out to one push service doesn't pay
 * a TLS handshake for each message. (All of this in lib/publicHttp.ts.)
 */
import { isPrivateIp } from '../services/embeds';
import { RequestFailed, requestPublic } from './publicHttp';
import { resolveHost, type HostAddress } from './resolveHost';

/** To the end of the TLS handshake. The lookup of the name, which may take
    five seconds of it, is part of that. */
const CONNECT_MS = 6_500;
/** Only the status matters, but the connection can be used again once the
    body has been read. A push service's is empty or a line; a longer one, or
    one still coming at the deadline, isn't worth it. */
const MAX_ANSWER_BYTES = 16 * 1024;

/** An address written out, in whatever notation, is checked like the rest. */
async function publicAddresses(hostname: string): Promise<HostAddress[]> {
  const open = (await resolveHost(hostname)).filter((a) => !isPrivateIp(a.address));
  if (open.length === 0) throw new RequestFailed('no public address');
  return open;
}

/** The response's status. Throws when the address isn't one to post to, can't
    be reached, or didn't answer in time (a `TimeoutError`). */
export async function postPublic(
  url: string,
  init: { headers: Record<string, string>; body: string | Buffer | null; timeoutMs: number },
): Promise<number> {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new RequestFailed('not an https address');
  const res = await requestPublic(target, {
    method: 'POST',
    // Some firewalls turn away requests that lack these two.
    headers: { accept: '*/*', 'user-agent': 'Zekktris/1.0', ...init.headers },
    body: init.body,
    addresses: publicAddresses,
    connectMs: CONNECT_MS,
    timeoutMs: init.timeoutMs,
    maxBody: MAX_ANSWER_BYTES,
    keep: true,
  });
  try {
    for await (const _ of res.body);
  } catch {
    // The status stands.
  }
  return res.status;
}
