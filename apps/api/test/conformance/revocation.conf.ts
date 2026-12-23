/** I: somebody is signed out, by others or by themselves, while they are connected.
 *  From the bus only: who says these things, and when, is up to the API. */
import { expect, it } from 'vitest';
import {
  ACK,
  claims,
  type Client,
  createCast,
  eventually,
  INVALID_SESSION,
  signIn,
  signToken,
  sql,
  useWorld,
} from './rig';

const world = useWorld();

const isAcked = (client: Client) => client.frames.some(({ text }) => text === ACK);

it('I1 a ban ends every device of that person within half a second', async () => {
  const { A, B } = await createCast();
  const devices = [
    await world.connect(A),
    await world.connect(A, { device: 'ios' }),
    await world.connect(A, { device: 'android' }),
  ];
  const [other, stranger] = [await world.connect(B), await world.open()];

  const saidAt = Date.now();
  world.bus.forceDisconnect(A);
  for (const device of devices) {
    expect(await device.end()).toEqual({ code: 4004, reason: 'account disabled' });
  }
  expect(Date.now() - saidAt).toBeLessThan(500);
  // Behind that the web app would never try again, not even once the ban is over.
  const texts = devices.flatMap(({ frames }) => frames.map(({ text }) => text));
  expect(texts).not.toContain(INVALID_SESSION);

  await world.fence(other);
  stranger.heartbeat(); // it hasn't said who it is
  await stranger.until('an ack', () => isAcked(stranger));
});

it('I1 a device that is still signed in comes back and has missed nothing', async () => {
  const { A, G1, general } = await createCast();
  // One device is signed out, and all of them are cut off for it.
  const lost = await signIn(A);
  const [signedOut, kept] = [await world.connect(A, { token: lost.token }), await world.connect(A)];
  await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${lost.sessionId}`;
  world.bus.forceDisconnect(A);
  await Promise.all([signedOut.end(), kept.end()]);
  const id = world.bus.message(general, G1);

  const back = await world.resume(kept);
  expect(back.events('MESSAGE_CREATE', { id })).toHaveLength(1);
  const refused = await world.open();
  refused.resume(signedOut.token, signedOut.sessionId, signedOut.seq);
  expect(await refused.end()).toEqual({ code: 4004, reason: 'session revoked' });
  expect(refused.events()).toHaveLength(0);
});

it('I5 a page that is closed takes the sockets of its browser with it, and no others', async () => {
  const { A, B } = await createCast();
  const { token, sessionId } = await signIn(A);
  const tabs = [await world.connect(A, { token }), await world.connect(A, { token })];
  const others = [await world.connect(A, { device: 'ios' }), await world.connect(B)];
  world.bus.sessionDisconnect(A, sessionId);
  for (const tab of tabs) {
    expect(await tab.end()).toEqual({ code: 1000, reason: 'page hide beacon' });
  }
  await world.fence(...others);
});

// Rust looks once a minute who has been signed out, and may end this socket then:
// see 12.3 C in gaps.slow.conf.ts. Node never does.
it('I6 a sign-out that nobody announces leaves the socket open, but it is its last', async () => {
  const { B, G1, general } = await createCast();
  const { token, sessionId } = await signIn(B);
  const client = await world.connect(B, { token });
  await sql`UPDATE sessions SET revoked_at = now() WHERE id = ${sessionId}`;
  const id = world.bus.message(general, G1);
  await client.event('MESSAGE_CREATE', { id });

  client.drop();
  const back = await world.open();
  back.resume(token, client.sessionId, client.seq);
  expect(await back.end()).toEqual({ code: 4004, reason: 'session revoked' });
});

it('I7 a token that runs out ends nothing, it is only good for getting in', async () => {
  const { B, G1, general } = await createCast();
  const { sessionId } = await signIn(B);
  const exp = Math.floor(Date.now() / 1000) + 2;
  const token = signToken(claims(B, sessionId, { exp }));
  const client = await world.connect(B, { token });
  await eventually('the token to run out', () => Date.now() / 1000 > exp);

  client.heartbeat();
  await client.until('an ack', () => isAcked(client));
  const id = world.bus.message(general, G1);
  await client.event('MESSAGE_CREATE', { id });
  client.drop();
  const back = await world.open();
  back.resume(token, client.sessionId, client.seq);
  expect(await back.end()).toEqual({ code: 4004, reason: 'invalid token' });
});
