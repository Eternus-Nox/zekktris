import { randomInt } from 'node:crypto';
import net from 'node:net';

/** Ports up to 39999 are below those the system hands to outgoing connections,
 *  so whoever stops can come back on the same one. */
const FIRST = 20_100;
/** Whoever listens on the first port of a block owns the rest: test processes
 *  that start together never go for the same port. */
const BLOCK = 50;
const BLOCKS = 398;

let next = 0;
let left = 0;

async function nextPort(): Promise<number> {
  while (left === 0) {
    const first = FIRST + randomInt(BLOCKS) * BLOCK;
    const guard = net.createServer().unref();
    if (await tryToListen(guard, first)) [next, left] = [first + 1, BLOCK - 1];
  }
  left--;
  return next++;
}

/** Listens on a free port, or on the one it had before. */
export async function listen(server: net.Server, port?: number): Promise<number> {
  if (port !== undefined) {
    if (await tryToListen(server, port)) return port;
    throw new Error(`somebody else took port ${port}`);
  }
  for (;;) {
    const candidate = await nextPort();
    if (await tryToListen(server, candidate)) return candidate;
  }
}

/** A port for a process that is about to start. */
export async function freePort(): Promise<number> {
  const server = net.createServer();
  const port = await listen(server);
  await closeServer(server);
  return port;
}

export function closeServer(server: net.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** False when the port is taken. */
export function tryToListen(server: net.Server, port: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const listening = () => {
      server.off('error', refused);
      resolve(true);
    };
    const refused = (error: NodeJS.ErrnoException) => {
      server.off('listening', listening);
      if (error.code === 'EADDRINUSE') resolve(false);
      else reject(error);
    };
    server.once('listening', listening).once('error', refused).listen(port, '127.0.0.1');
  });
}
