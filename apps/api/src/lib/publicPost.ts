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
 * a TLS handshake for each message.
 */
import { isIP, type LookupFunction } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import { isPrivateIp } from '../services/embeds';
import { resolveHost } from './resolveHost';

const lookupPublic: LookupFunction = (hostname, options, callback) => {
  resolveHost(hostname).then(
    (addresses) => {
      const open = addresses.filter((a) => !isPrivateIp(a.address));
      const first = open[0];
      if (!first) return callback(new Error('no public address'), '', 0);
      if (options.all) callback(null, open);
      else callback(null, first.address, first.family);
    },
    (err: NodeJS.ErrnoException) => callback(err, '', 0),
  );
};

/** One Agent per host, for the hosts used last. An Agent never forgets a host
    it has talked to, and anyone can name new ones without end. */
const agents = new Map<string, Agent>();
export const AGENTS_MAX = 50;
/** To the end of the TLS handshake. The lookup of the name, which may take
    five seconds of it, is part of that. */
const CONNECT_MS = 6_500;
/** How long an idle connection is used again. Long enough for the messages of
    one fan-out. Many servers close theirs after two seconds, and a message
    sent into that is lost. */
const KEEP_IDLE_MS = 1_000;

function agentFor(origin: string): Agent {
  const agent =
    agents.get(origin) ??
    new Agent({
      keepAliveTimeout: KEEP_IDLE_MS,
      connect: { timeout: CONNECT_MS, lookup: lookupPublic },
    });
  // Last in the map is the one used last.
  agents.delete(origin);
  agents.set(origin, agent);
  if (agents.size > AGENTS_MAX) {
    const [oldest, unused] = agents.entries().next().value!;
    agents.delete(oldest);
    // Lets what is still under way finish; every send has its deadline.
    void unused.close().catch(() => undefined);
  }
  return agent;
}

/** For tests. */
export function keptAgents(): string[] {
  return [...agents.keys()];
}

/** The response's status. Throws when the address isn't one to post to, can't
    be reached, or didn't answer in time (a `TimeoutError`). */
export async function postPublic(
  url: string,
  init: { headers: Record<string, string>; body: string | Buffer | null; timeoutMs: number },
): Promise<number> {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new Error('not an https address');
  // An address written out is connected to without a lookup.
  const host = target.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host) !== 0 && isPrivateIp(host)) throw new Error('no public address');
  const res = await undiciFetch(target, {
    method: 'POST',
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeoutMs),
    dispatcher: agentFor(target.origin),
  });
  // Only the status matters, but the connection can be used again once the
  // body has been read. A push service's is empty or a line; a longer one, or
  // one still coming at the deadline, isn't worth it.
  try {
    let left = 16 * 1024;
    for await (const chunk of res.body ?? []) {
      left -= (chunk as Uint8Array).byteLength;
      if (left < 0) break;
    }
  } catch {
    // The status stands.
  }
  return res.status;
}
