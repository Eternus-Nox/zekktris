/**
 * K6: people vanish from a call, at the real pace and with the API beside the
 * gateway. On Node the gateway ends the call, but the API has everybody on its
 * list who was in one when it started. Beside Rust only the API ends it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { type Cast, type Client, createCast, eventually, joinVoice, sql, useWorld } from './rig';

describe.concurrent('K6 somebody vanishes, and everybody is told once, 45 to 48 s later', () => {
  const world = useWorld({ sideBySide: true });
  let inChannel: Cast;
  let inCall: Cast;
  let onStage: Cast;

  beforeAll(async () => {
    [inChannel, inCall, onStage] = [await createCast(), await createCast(), await createCast()];
    await joinVoice(inChannel.A, inChannel.voice, inChannel.G1);
    await joinVoice(inCall.A, inCall.dmAE, null);
    await sql`
      UPDATE channels SET dm_active_call_initiator_id = ${inCall.E},
             dm_active_call_started_at = now(), dm_active_call_answered_at = now()
       WHERE id = ${inCall.dmAE}`;
    await sql`
      INSERT INTO stage_participants (channel_id, user_id, is_speaker)
      VALUES (${onStage.stage}, ${onStage.A}, true)`;
    await world.startApi();
  });

  /** A comes and vanishes. Resolves when nobody has anything left to do for it. */
  async function vanish(watcher: Client, { A }: Cast, event: string): Promise<void> {
    const a = await world.connect(A);
    const vanishedAt = Date.now();
    a.drop();
    const { at } = await watcher.event(event, undefined, 55_000);
    expect(at - vanishedAt).toBeGreaterThanOrEqual(45_000);
    expect(at - vanishedAt).toBeLessThan(50_000);
    await watcher.event('PRESENCE_UPDATE', { user_id: A, status: 'offline' });
    const isListed = () => String(A) in world.redis.hash('zekktris:gateway:gone');
    await eventually('the API to have dealt with it, too', () => !isListed(), 75_000);
    await world.fence(watcher);
  }

  it('K2 from a voice channel', async () => {
    const o = await world.connect(inChannel.O);
    await vanish(o, inChannel, 'VOICE_STATE_UPDATE');
    expect(o.events('VOICE_STATE_UPDATE')).toHaveLength(1);
  }, 130_000);

  it('K4 from a 1:1 call', async () => {
    const e = await world.connect(inCall.E);
    await vanish(e, inCall, 'VOICE_STATE_UPDATE');
    expect(e.events('VOICE_STATE_UPDATE')).toHaveLength(1);
    expect(e.events('MESSAGE_CREATE').map(({ d }) => d.type)).toEqual(['system_call']);
  }, 130_000);

  it('K5 from a stage', async () => {
    const o = await world.connect(onStage.O);
    await vanish(o, onStage, 'STAGE_PARTICIPANTS_UPDATE');
    expect(o.events('STAGE_PARTICIPANTS_UPDATE').map(({ d }) => d.participants)).toEqual([[]]);
  }, 130_000);
});
