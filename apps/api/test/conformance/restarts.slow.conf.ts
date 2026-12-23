/** O: what a crash leaves behind, and what the API's absence must not do. */
import { describe, expect, it } from 'vitest';
import { createCast, eventually, joinVoice, sql, TARGET, useWorld } from './rig';

describe('the gateway crashes', () => {
  const world = useWorld({ wholeApi: true });

  it('O3, O6 whoever stays away reads offline soon, and is out of the call in the end', async () => {
    const { A, B, C, G1, voice } = await createCast();
    for (const person of [A, C]) await joinVoice(person, voice, G1);
    if (TARGET === 'rust') await world.startApi(); // it ends calls, and only it
    for (const person of [A, B, C]) await world.connect(person);
    await world.target.kill();
    const startedAt = Date.now();
    await world.startTarget();
    const readyAt = Date.now();
    const a = await world.connect(A);

    // The entry of the crashed one is good for 45 s, and every 30 s somebody
    // looks. Rust doesn't in its first minute: people may be slow to return.
    const offline = { user_id: B, status: 'offline' };
    const { at } = await a.event('PRESENCE_UPDATE', offline, 80_000);
    if (TARGET === 'rust') expect(at - startedAt).toBeGreaterThanOrEqual(60_000);

    // Whoever was in a call has a minute to return, and then the usual 45 s.
    const left = await a.event('VOICE_STATE_UPDATE', { userId: C, channelId: null }, 60_000);
    expect(left.at - startedAt).toBeGreaterThanOrEqual(105_000);
    expect(left.at - readyAt).toBeLessThan(110_000);
    await a.event('PRESENCE_UPDATE', { user_id: C, status: 'offline' });

    await world.fence(a);
    expect(a.events('VOICE_STATE_UPDATE', { userId: A })).toEqual([]);
    expect(a.events('PRESENCE_UPDATE', { user_id: A, status: 'offline' })).toEqual([]);
    expect(await sql`SELECT 1 FROM voice_states WHERE user_id = ${A}`).toHaveLength(1);
  }, 180_000);
});

describe('the API is gone', () => {
  const world = useWorld();

  it('O5 nobody else takes the lead of the background jobs', async () => {
    const leader = () => world.redis.call('GET', 'zekktris:cluster:leader');
    const ticks = () => world.bus.sent('_zk.internal.tick').length;
    const api = await world.startApi();
    // Whoever wants the lead tries every 10 s.
    const first = await eventually('the API to lead', leader, 15_000);
    await api.process.kill();
    await eventually('the end of its lease', () => leader() === null, 31_000);

    // The gateway has had time for that when it has ticked three times, every 5 s.
    const before = ticks();
    await eventually('three ticks', () => ticks() >= before + 3, 20_000);
    expect(leader()).toBeNull();
    await world.startApi();
    expect(await eventually('the API to lead again', leader, 15_000)).not.toBe(first);
  }, 120_000);
});
