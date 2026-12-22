/**
 * Looking up names someone else chose
 * -----------------------------------
 * dns.lookup leaves a name to the system and holds one of Node's few worker
 * threads until that gives up: ten seconds and more when the name's server
 * stays silent. A few dozen such names, as push endpoints or as links in
 * messages, left no thread for anyone else, so pushes to Google and new
 * connections to the database waited too. A Resolver asks over sockets of its
 * own.
 *
 * It is as patient as the system, though: a name that isn't in any cache can
 * take a second, and Docker's name server takes four while the first of the
 * host's own is down. That needs a new Resolver for each question. One that
 * is used again goes by how fast its last answers were, and gives up on
 * everything else after a quarter of a second.
 */
import { Resolver } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface HostAddress {
  address: string;
  family: 4 | 6;
}

/** Nobody waits longer than this for a name. */
const GIVE_UP_MS = 5_000;
/** Questions get lost, and name servers go down. Without an answer after this
    long, ask again, and the next server first. */
const ASK_AGAIN_MS = 1_500;
/** With an IPv4 address in hand, how much longer to wait for IPv6 ones. */
const IPV6_LATER_MS = 250;

let nameServers: string[] | null = null;
/** Tests only: ask these instead of the system's (null: the system's again). */
export function __setNameServers(servers: string[] | null): void {
  nameServers = servers;
}

/** The answer says that there is no such address; asking again won't help. */
const isNo = (err: unknown): boolean => {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOTFOUND' || code === 'ENODATA';
};

/** A host's addresses of one kind. The first real answer counts, whichever
    time of asking it is to. */
function ask(host: string, family: 4 | 6): { answer: Promise<string[]>; stop: () => void } {
  const asked: Resolver[] = [];
  let again: NodeJS.Timeout | undefined;
  let giveUp: NodeJS.Timeout | undefined;
  let over = false;
  const stop = (): void => {
    over = true;
    clearTimeout(again);
    clearTimeout(giveUp);
    for (const r of asked) r.cancel();
  };
  const answer = new Promise<string[]>((resolve, reject) => {
    const started = performance.now();
    let waiting = 0;
    const once = (): void => {
      clearTimeout(again);
      const left = GIVE_UP_MS - (performance.now() - started);
      if (over || left < 100) return;
      const r = new Resolver({ timeout: Math.round(left), tries: 1 });
      const servers = nameServers ?? r.getServers();
      const first = asked.length % servers.length;
      r.setServers([...servers.slice(first), ...servers.slice(0, first)]);
      asked.push(r);
      waiting++;
      again = setTimeout(once, ASK_AGAIN_MS);
      (family === 4 ? r.resolve4(host) : r.resolve6(host)).then(resolve, (err: unknown) => {
        waiting--;
        if (isNo(err)) reject(err);
        // This server can't say: the next one may, as long as there is one
        // that wasn't asked yet.
        else if (waiting === 0 && asked.length < servers.length) once();
        else if (waiting === 0 && asked.length > servers.length) reject(err);
      });
    };
    giveUp = setTimeout(() => {
      reject(Object.assign(new Error(`no answer for ${host}`), { code: 'ETIMEOUT' }));
    }, GIVE_UP_MS);
    once();
  });
  answer.then(stop, stop);
  return { answer, stop };
}

/** Every address of a host (as in URL.hostname), IPv4 first: many container
    networks only pretend to have IPv6. Throws when it has none. */
export async function resolveHost(hostname: string): Promise<HostAddress[]> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const written = isIP(host);
  if (written === 4 || written === 6) return [{ address: host, family: written }];
  const four = ask(host, 4);
  const six = ask(host, 6);
  // Its failure only matters if there is no IPv4 address either.
  const v6 = six.answer.catch((): string[] => []);
  try {
    const v4 = await four.answer.catch(async (err: unknown) => {
      if ((await v6).length === 0) throw err;
      return [];
    });
    const enough = (): Promise<string[]> => new Promise((r) => setTimeout(r, IPV6_LATER_MS, []));
    const others = await (v4.length > 0 ? Promise.race([v6, enough()]) : v6);
    return [
      ...v4.map((address) => ({ address, family: 4 as const })),
      ...others.map((address) => ({ address, family: 6 as const })),
    ];
  } finally {
    four.stop();
    six.stop();
  }
}
