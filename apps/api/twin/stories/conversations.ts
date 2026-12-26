import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

/** The newest DM that one of them is in. */
export const newestOf = (world: World, { id }: Person) => world.tables.get('dm_recipients')!.findLast((row) => row.user_id === id)!.channel_id as string;

/** People in each of them, and sometimes one who isn't. */
export const inside = ({ nick, nora, otto, bea, kid, pam, timo, mute, dms, family }: Town): Array<[string, Person[]]> => [
  [dms.open, [nick, nora, bea]], [dms.shy, [nick, bea]], [dms.group, [nick, otto, mute]], [dms.secret, [nick, otto]], [dms.alone, [nick]], [dms.child, [nick, kid]], [dms.childOpen, [nora, kid]],
  [dms.childAlone, [kid]], [dms.childGroup, [nora, kid]], [dms.childFriend, [bea, kid]], [dms.home, [pam, kid]], [dms.grown, [nick, family.grown]], [dms.unsaid, [family.gus, family.unsaid]], [dms.kim, [nick, family.kim]],
  [dms.blocked, [nora, timo]], [dms.foes, [nora, timo]], [dms.silent, [nick]], [dms.silentToo, [nick]],
];
const everywhere = (town: Town) => inside(town).flatMap(([dm, people]) => people.map((who) => [dm, who] as const));

const beginning: Story = {
  name: 'conversations: everyone begins one with everyone',
  more(world, { lost, nick, nora }) {
    // The only server they were both in is gone.
    for (const name of ['here', 'there']) world.member(lost, world.person(name, { allow_dms_from_server_members: true }));
    // From when one of them had closed the first.
    world.dm([nick, nora]);
  },
  async tell({ get, post, town, world }) {
    const { olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, kid, mute, ban, bob, stan, pam, family, garden } = town;
    const { alone, unsaid, kim, grown, almost, young, gina } = family;
    const [here, there] = ['here', 'there'].map((name) => {
      const { id } = world.tables.get('users')!.find((row) => row.username === `${name}_${world.number}`)!;
      const { id: session } = world.tables.get('sessions')!.find((row) => row.user_id === id)!;
      return { id, name, session, token: `Bearer ${world.token(id as string, session as string)}` } as Person;
    }) as [Person, Person];
    const targets = [olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, kid, mute, ban, bob, pam, alone, unsaid, kim, grown, almost, young];
    for (const who of [nick, nora, mona, adam, timo, bea, kid, kim, unsaid, alone, grown, gina, mute, bob, stan, null]) {
      for (const { id: recipientId } of targets) await post(who, '/users/@me/channels', { recipientId });
      await get(who, '/users/@me/channels');
    }
    for (const [who, whom] of [[here, there], [there, here], [here, adam], [mona, here]] as const) await post(who, '/users/@me/channels', { recipientId: whom.id });
    for (const recipientId of [garden, '1']) await post(olga, '/users/@me/channels', { recipientId });
    await post(olga, '/users/@me/channels', { recipientId: timo.id }, { shaken: true });
  },
};

/** Closing one and beginning the next would fill the other one's list. */
const againAndAgain: Story = {
  name: 'conversations: one with the same person, again and again',
  async tell({ get, post, delete: remove, town }) {
    const { olga, adam, timo } = town;
    // Only she can: she takes nothing from strangers. Ten times a day.
    for (let n = 0; n < 17; n++) {
      const [who, whom] = n % 3 ? [olga, timo] : [timo, olga];
      const { json } = await post(who, '/users/@me/channels', { recipientId: whom.id });
      const { channel } = json as { channel?: { id: string } };
      if (channel) await remove(who, `/users/@me/channels/${channel.id}`);
    }
    // With somebody else it goes on.
    await post(olga, '/users/@me/channels', { recipientId: adam.id });
    for (const who of [olga, timo]) await get(who, '/users/@me/channels');
  },
};

const previews: Story = {
  name: 'conversations: who shows what is in a notification',
  async tell({ get, patch, town }) {
    const { nick, nora, olga, dms } = town;
    for (const [dm, who] of everywhere(town)) {
      for (const showContent of [true, true, null, null, false]) await patch(who, `/users/@me/channels/${dm}/notification-preview`, { showContent });
      await get(who, `/users/@me/channels/${dm}/settings`);
    }
    for (const channel of [town.channels.general, nick.id]) await patch(olga, `/users/@me/channels/${channel}/notification-preview`, { showContent: true });
    await patch(nora, `/users/@me/channels/${dms.open}/notification-preview`, { showContent: true }, { shaken: true });
  },
};

const disappearing: Story = {
  name: 'conversations: everyone lets things disappear',
  more(world, { nick, mute, hush, dms }) {
    for (const who of [mute, hush]) world.dm([nick, who]);
    for (const channel_id of [dms.group, dms.home]) world.add('dm_settings', { channel_id, ttl_seconds_after_read: 60, updated_at: world.at(-86_400_000) });
    for (const { id } of world.tables.get('channels')!.filter((row) => row.type === 'dm' || row.type === 'group_dm')) {
      const [first, second] = world.tables.get('dm_recipients')!.filter((row) => row.channel_id === id).map((row) => ({ id: row.user_id }) as Person);
      for (const by of [first!, second ?? null, first!, second ?? null]) world.message(id as string, by, 'a timed one', { expire_after_seconds: 60 });
    }
  },
  async tell({ get, patch, again, town, world }) {
    const { nick, nora, mute, hush, olga, dms, channels } = town;
    for (const [dm, who] of everywhere(town)) {
      for (const ttlSecondsAfterRead of [null, 30, 30, 2_419_200, null, null, 7200]) await patch(who, `/users/@me/channels/${dm}/settings`, { ttlSecondsAfterRead });
      again('dm-disappearing');
      await get(who, `/users/@me/channels/${dm}/settings`);
      await get(who, `/channels/${dm}/messages`);
    }
    for (const ttlSecondsAfterRead of [0, 1, 2_419_201, 1.5, -1, 1e21]) await patch(nick, `/users/@me/channels/${dms.shy}/settings`, { ttlSecondsAfterRead });
    for (const who of [mute, hush]) {
      for (const ttlSecondsAfterRead of [null, 5]) await patch(who, `/users/@me/channels/${newestOf(world, who)}/settings`, { ttlSecondsAfterRead });
    }
    await patch(olga, `/users/@me/channels/${dms.open}/settings`, { ttlSecondsAfterRead: 5 });
    await patch(olga, `/users/@me/channels/${channels.general}/settings`, { ttlSecondsAfterRead: 5 });
    again('dm-disappearing');
    for (let n = 1; n < 13; n++) await patch(nora, `/users/@me/channels/${dms.open}/settings`, { ttlSecondsAfterRead: n });
    again('dm-disappearing');
    await patch(nora, `/users/@me/channels/${dms.open}/settings`, { ttlSecondsAfterRead: 7 }, { shaken: true });
  },
};

const salt = 'c2FsdHNhbHRzYWx0c2FsdA==';
const [one, two] = ['A', 'B'].map((letter) => `${letter.repeat(43)}=`) as [string, string];

/** What was written with a password, and what is left without it. */
const written = (world: World) => {
  for (const { id } of world.tables.get('channels')!.filter((row) => row.type === 'dm' || row.type === 'group_dm')) {
    const dm = id as string;
    const [first, second] = world.tables.get('dm_recipients')!.filter((row) => row.channel_id === dm).map((row) => ({ id: row.user_id }) as Person);
    world.message(dm, first!, 'before');
    world.message(dm, first!, 'zkE2EE/v1/AAAA');
    world.message(dm, first!, 'zkE2EE/v1/taken back', { deleted_at: world.at(-1000) });
    world.message(dm, second ?? null, 'zkE2EE is what I use');
    world.message(dm, second ?? null, 'zke2ee/ in small letters');
    world.attachment(world.message(dm, second ?? null, ''), 'photo.ZKE');
    world.attachment(world.message(dm, second ?? null, 'plain'), 'photo.zke.png');
    world.message(dm, first!, 'too late', { expire_after_seconds: 60, expires_at: world.at(-1000) });
    world.message(dm, first!, 'taken back', { deleted_at: world.at(-1000) });
    world.message(dm, null, 'the pet says zkE2EE/', { type: 'system_pet' });
    world.message(dm, null, 'zkE2EE/ said the pet', { type: 'system_pet' });
    world.message(dm, second ?? null, 'zkE2EE/v1/BBBB');
  }
};

const passwords: Story = {
  name: 'conversations: everyone sets a password',
  more: written,
  async tell({ get, put, delete: remove, town }) {
    const e2ee = (dm: string, what: string) => `/users/@me/channels/${dm}/e2ee-${what}`;
    for (const [dm, people] of inside(town)) {
      const [first, other = first] = people as [Person, Person?];
      for (const [who, verifier, purgeProof] of [[first, 'dg=='.padStart(40, 'A'), one], [other, one, two], [other, one, one], [first, one, one]] as const) await put(who, e2ee(dm, 'purge-proof'), { verifier, purgeProof });
      for (const body of [{ verifier: one }, { verifier: one, purgeProof: two }] as Json[]) await remove(first, e2ee(dm, 'disable'), body);
      for (const [who, body] of [
        [first, { salt, verifier: one }], [other, { salt, verifier: two }], [other, { salt, verifier: one }], [first, { salt, verifier: one, purgeProof: one }], [first, { salt: `x${salt.slice(1)}`, verifier: one }],
      ] as const) {
        await put(who, e2ee(dm, 'enable'), body);
      }
      for (const [who, verifier, purgeProof] of [[other, two, one], [other, one, two], [first, one, two], [first, one, one]] as const) await put(who, e2ee(dm, 'purge-proof'), { verifier, purgeProof });
      await get(first, '/users/@me/channels');
      for (const body of [{ verifier: two, purgeProof: two }, { verifier: one }, { verifier: one, purgeProof: one }, { verifier: one, purgeProof: two }, { verifier: one, purgeProof: two }] as Json[]) {
        await remove(other, e2ee(dm, 'disable'), body);
      }
      await get(first, `/channels/${dm}/messages`);
      await put(first, e2ee(dm, 'enable'), { salt, verifier: two, purgeProof: two });
    }
  },
};

const passwordsShaken: Story = {
  name: 'conversations: passwords, with something wrong',
  more: written,
  async tell({ put, delete: remove, town }) {
    const { nick, nora, olga, dms, channels } = town;
    const e2ee = `/users/@me/channels/${dms.open}/e2ee`;
    for (const body of [{ salt: 'x'.repeat(19), verifier: one }, { salt: 'x'.repeat(29), verifier: one }, { salt, verifier: 'x'.repeat(49) }, { salt, verifier: `${'x'.repeat(40)}-` }, { salt, verifier: `${one}\n` }]) await put(nick, `${e2ee}-enable`, body);
    for (const channel of [dms.open, channels.general]) {
      await put(olga, `/users/@me/channels/${channel}/e2ee-enable`, { salt, verifier: one });
      await put(olga, `/users/@me/channels/${channel}/e2ee-purge-proof`, { verifier: one, purgeProof: one });
      await remove(olga, `/users/@me/channels/${channel}/e2ee-disable`, { verifier: one });
    }
    await put(nora, `${e2ee}-enable`, { salt, verifier: one, purgeProof: one }, { shaken: true });
    await put(nick, `${e2ee}-purge-proof`, { verifier: one, purgeProof: one }, { shaken: true });
    await remove(nora, `${e2ee}-disable`, { verifier: one, purgeProof: one }, { shaken: true });
  },
};

export default [beginning, againAndAgain, previews, disappearing, passwords, passwordsShaken] satisfies Story[];
