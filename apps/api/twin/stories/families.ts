import type { Json } from '../json';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { someone } from './small-changes-of-servers';

const MINUTE = 60_000;
const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;
/** Whoever has to do with it, and some who haven't. */
const everybody = ({ family, kid, pam, mona, bea, nora, nick, olga, timo, mute, ban, lena, stan }: Town): Person[] =>
  [family.unsaid, family.gus, family.gina, family.gil, family.kim, family.alone, family.young, family.tiny, family.toby, family.almost, family.grown, kid, pam, mona, bea, nora, nick, olga, timo, mute, ban, lena, stan];

/** Links of every kind, guardians with as many children as they may have, and
 *  children with as many guardians. */
function links(world: World, town: Town): void {
  const { olga, pam, nora, otto, kid } = town;
  const { gina, gil, gus, kim, grown, unsaid } = town.family;
  const proven = { email_proven_at: world.at(-MINUTE) };
  for (const who of [gina, gus, pam, olga, town.family.alone]) Object.assign(row(world, 'users', who.id), proven);
  const link = (guardian: Person, child: Person, status: string, initiated_by = 'parent', more: Row = {}) =>
    world.add('parent_child_links', { parent_id: guardian.id, child_id: child.id, status, initiated_by, created_at: world.at(-MINUTE), ...more });
  const child = (name: string) => world.person(name, { date_of_birth: '2012-01-01' });
  const full = world.person('full', proven);
  for (let n = 0; n < 6; n++) link(full, child(`full${n}`), 'active');
  // One of these six is 18 today.
  const nearly = world.person('nearly', proven);
  for (let n = 0; n < 5; n++) link(nearly, child(`nearly${n}`), 'active');
  link(nearly, grown, 'active');
  for (const guardian of [full, nearly]) {
    link(guardian, child(`asked_by_${guardian.name}`), 'pending');
    link(guardian, child(`asks_${guardian.name}`), 'pending', 'child');
  }
  // Two watch over them already.
  link(olga, kim, 'pending');
  link(gus, kim, 'pending', 'child');
  link(gus, town.family.almost, 'active', 'child');
  // Guardians who are children themselves, once around.
  link(kid, gus, 'pending');
  link(unsaid, pam, 'pending');
  link(pam, gus, 'active');
  // Each has asked the other, at the same moment.
  link(nora, otto, 'pending');
  link(otto, nora, 'pending');
  // Over since they were 18. One of them had asked for it, one wants it the other way round now.
  const over = { accepted_at: world.at(-MINUTE), revoked_at: world.at(-MINUTE) };
  link(gina, world.person('free'), 'revoked', 'child', over);
  const left = world.person('left');
  link(gil, left, 'revoked', 'parent', over);
  link(left, gil, 'pending');
}

const LINKED = ['full', 'nearly', 'full0', 'nearly0', 'asked_by_full', 'asks_full', 'asked_by_nearly', 'asks_nearly', 'free', 'left'];
const linked = (world: World) => LINKED.map((name) => someone(world, name));

const asking: Story = {
  name: 'family: everyone wants to watch over everyone',
  more: links,
  async tell({ get, post, again, town, world }) {
    const n = world.number;
    const { olga, dan, bob, family } = town;
    const whom = [...everybody(town).slice(0, 14), town.otto, dan, town.ban, bob, ...linked(world).filter((one) => !one.name.endsWith('0'))];
    for (const who of [...everybody(town), ...linked(world), null]) {
      for (const [i, one] of whom.entries()) {
        if (i % 15 === 0) again('family-link');
        await post(who, '/family/links', { username: `${one.name}_${n}` });
      }
      await get(who, '/family/me');
    }
    again('family-link');
    for (const username of [`KID_${n}`, ` kid_${n}\n`, `\u00a0kid_${n}\u2003`, `@kid_${n}`, `k_d_${n}`, `k%_${n}`, 'nobody', ' ', `kid_${n}\u0000`, `İ_${n}`, 'x'.repeat(64), 'x'.repeat(65)]) await post(olga, '/family/links', { username });
    await post(town.stan, '/family/links', { username: `lena_${n}` }, { shaken: true, fresh: ['family-link'] });
    // They hear of it.
    for (const who of [town.lena, town.kid, family.gina, family.kim, someone(world, 'free')]) await get(who, '/family/me');
  },
};

const tooOften: Story = {
  name: 'family: asking too often',
  async tell({ post, town: { nick, nora, kid }, world }) {
    const ask = (who: Person, whom: Person) => post(who, '/family/links', { username: `${whom.name}_${world.number}` });
    // What isn't a request at all doesn't count.
    for (let n = 0; n < 33; n++) await (n % 3 ? ask(nick, nora) : post(nick, '/family/links', {}));
    // Others may still, and those who may not are counted as well.
    await ask(nora, nick);
    for (let n = 0; n < 22; n++) await ask(kid, nora);
    // Nor does a child say yes more often, whoever asked it.
    for (let n = 0; n < 48; n++) await post(kid, `/family/links/${n % 3 ? nora.id : 'x'}/accept`);
    await post(nora, `/family/links/${kid.id}/accept`);
  },
};

const yes = async (twin: Twin, who: Person | null, other: string): Promise<void> => {
  await twin.post(who, `/family/links/${other}/accept`);
  await twin.post(who, `/family/child-requests/${other}/accept`);
};

const accepting: Story = {
  name: 'family: everyone says yes to everyone',
  // A server that can't send mail lets nobody be found by their address.
  settings: { SMTP_FROM: 'zekktris@example.test' },
  more: links,
  async tell(twin) {
    const { get, post, again, town, world } = twin;
    const { gina, family, garden } = { ...town, gina: town.family.gina };
    const all = [...everybody(town), town.otto, ...linked(world)];
    for (const who of [...all, null]) {
      for (const [n, other] of all.entries()) {
        if (n % 30 === 0) again('family-request');
        await yes(twin, who, other.id);
      }
      await get(who, '/family/me');
    }
    await yes(twin, gina, garden);
    // Once more, by those who have done so.
    for (const [who, other] of [[family.alone, family.gil], [gina, family.alone], [family.tiny, gina]] as const) await yes(twin, who, other.id);
    await post(family.tiny, `/family/links/${gina.id}/accept`, { any: 'thing' }, { shaken: true });
    await post(gina, `/family/child-requests/${family.alone.id}/accept`, undefined, { shaken: true });
  },
};

/** Children who have a guardian, and others who want to be one too. */
function wanted(world: World, town: Town): void {
  links(world, town);
  const { pam, mona, olga, nick, nora, kid, timo, adam, bea, ban } = town;
  const { gina, gus, kim, alone, almost, grown } = town.family;
  const link = (guardian: Person, child: Person, initiated_by = 'parent', more: Row = {}) =>
    world.add('parent_child_links', { parent_id: guardian.id, child_id: child.id, status: 'pending', initiated_by, created_at: world.at(-MINUTE), ...more });
  const agreed = { agreed_at: world.at(-MINUTE) };
  link(mona, kid);
  link(gus, kid, 'child');
  // They wait already: one who may have no more children, and a child.
  for (const who of [olga, someone(world, 'full'), kim]) link(who, kid, 'parent', agreed);
  link(gina, kid, 'child', agreed);
  // There are two, or none, or there was one until today or is until tomorrow.
  link(nora, kim, 'parent', agreed);
  link(olga, alone, 'parent', agreed);
  link(pam, alone, 'child', agreed);
  for (const child of [grown, almost]) link(mona, child, 'parent', agreed);
  link(nick, kid, 'parent', { ...agreed, status: 'revoked', revoked_at: world.at(-MINUTE) });
  // Of these the first one never comes back, or in a while, or the child's age isn't its own.
  const paused = world.person('paused', { banned_at: world.at(-MINUTE), banned_until: world.at(300 * MINUTE) });
  for (const [name, keeper, date_of_birth] of [['dropped', ban, '2012-01-01'], ['held', paused, '2012-01-01'], ['older', adam, '2000-01-01']] as const) {
    const ward = world.person(name, { date_of_birth });
    link(keeper, ward, 'parent', { status: 'active' });
    link(timo, ward, 'parent', agreed);
    link(bea, ward);
  }
}

const second: Story = {
  name: 'family: a second guardian needs the yes of the first',
  settings: { SMTP_FROM: 'zekktris@example.test' },
  more: wanted,
  async tell(twin) {
    const { get, post, delete: remove, town, world } = twin;
    const { pam, mona, olga, nick, nora, kid, garden, family } = town;
    const { gina, gil, gus, kim, alone, almost, grown } = family;
    const full = someone(world, 'full');
    const all = [pam, mona, olga, nick, nora, full, gina, gil, gus, kid, kim, alone, almost, grown];
    const other = (child: { id: string }, who: { id: string }) => `/family/children/${child.id}/guardians/${who.id}`;
    const look = async (...whom: Person[]) => {
      for (const who of whom) await get(who, '/family/me');
    };
    await look(...all);
    // By those who can't, and for those who don't wait.
    for (const [child, asks] of [[kid, mona], [kid, gus], [kid, nick], [kid, nora], [kid, pam], [kid, { id: garden }], [kim, gina], [alone, olga], [alone, pam], [grown, mona], [almost, gina], [nora, pam], [{ id: '1' }, olga]] as const) {
      for (const who of [pam, gina, ...(asks === mona ? [...all, null] : [])]) {
        await post(who, `${other(child, asks)}/accept`);
        await remove(who, other(child, asks));
      }
    }
    // Whoever only waits sees nothing of the child, and can change nothing.
    for (const what of ['restrictions', 'watch-words', 'flags', 'friends', 'guilds', 'channels']) await get(olga, `/family/children/${kid.id}/${what}`);
    await post(olga, `/family/children/${kid.id}/blocked-guilds`, { guildId: garden });
    // The one who was asked says yes, and once more.
    for (const [who, whom] of [[kid, mona], [gus, kid], [kid, olga], [gina, kid], [kid, full], [kim, nora], [mona, kid]] as const) for (let times = 0; times < 2; times++) await yes(twin, who, whom.id);
    await look(pam, mona, gus, kid);
    // The first one says no, and then they ask anew.
    for (let times = 0; times < 2; times++) await remove(pam, other(kid, mona));
    await post(mona, '/family/links', { username: `kid_${world.number}` });
    await look(mona, kid);
    await post(pam, `${other(kid, mona)}/accept`);
    await yes(twin, kid, mona.id);
    // By its handle the child takes one back that waits.
    const [handle] = ((await get(kid, '/family/me')).json as { outgoingParentRequests: Array<{ id: string; displayName: string }> }).outgoingParentRequests.filter((one) => one.displayName.startsWith('gina'));
    for (const one of [gina.id, handle!.id, handle!.id]) await remove(kid, `/family/links/${one}`);
    // One who may have no more, one who does, and then there is no place left.
    for (const asks of [full, kim, mona, mona, gus, olga]) await post(pam, `${other(kid, asks)}/accept`);
    for (const who of [gil, gina]) await post(who, `${other(kim, nora)}/accept`);
    await post(pam, `${other(almost, mona)}/accept`);
    await look(pam, mona, gus, olga, kid, almost);
    for (const who of [pam, mona]) await remove(who, other(kid, who === pam ? mona : pam));
    // The first one leaves, and then the second: nobody has answered the others yet.
    for (const who of [pam, mona]) {
      await remove(who, `/family/links/${kid.id}`);
      await look(pam, mona, gus, olga, kid);
      await post(who, `${other(kid, gus)}/accept`);
    }
    await yes(twin, gus, kid.id);
    await yes(twin, kid, olga.id);
    // Those who wait take it back themselves.
    await remove(olga, `/family/links/${kid.id}`);
    await look(gus, olga, kid);
    await yes(twin, alone, olga.id);
    for (const who of [pam, gina]) await yes(twin, who, alone.id);
    await remove(olga, other(alone, gina), { any: 'thing' }, { shaken: true });
    await post(olga, `${other(alone, pam)}/accept`, undefined, { shaken: true });
    await look(olga, pam, alone);

    const [dropped, held, older] = ['dropped', 'held', 'older'].map((name) => someone(world, name)) as [Person, Person, Person];
    for (const ward of [dropped, held, older]) {
      await look(town.timo, ward);
      for (const who of [town.timo, town.bea]) await yes(twin, ward, who.id);
      await look(town.timo, town.bea, ward);
    }
    await post(town.adam, `${other(older, town.timo)}/accept`);
    await twin.change(`UPDATE users SET date_of_birth = '2012-01-01' WHERE id = ${older.id}`);
    await look(town.adam, older);
    for (const who of [town.timo, town.bea]) await post(town.adam, `${other(older, who)}/accept`);
    await twin.change(`UPDATE users SET date_of_birth = '2000-01-01' WHERE id = ${older.id}`);
    await yes(twin, older, town.bea.id);
    await post(nora, '/family/links', { username: `older_${world.number}` });
  },
};

/** Days, and an hour less or more. */
const [JUST_IN, OVER] = [30 * 24 * 60 - 60, 30 * 24 * 60 + 60].map((minutes) => -minutes * MINUTE) as [number, number];

const late: Story = {
  name: 'family: nobody waits for an answer longer than 30 days',
  settings: { SMTP_FROM: 'zekktris@example.test' },
  more(world, { pam, mona, olga, nick, nora, adam, timo, kid, family }) {
    const { gina, gus, alone, young } = family;
    for (const who of [gina, gus, olga, adam, mona, nick]) Object.assign(row(world, 'users', who.id), { email_proven_at: world.at(-MINUTE) });
    const link = (guardian: Person, child: Person, initiated_by: string, asked: number, agreed: number | null = null, status = 'pending') =>
      world.add('parent_child_links', { parent_id: guardian.id, child_id: child.id, status, initiated_by, created_at: world.at(asked), agreed_at: agreed && world.at(agreed) });
    // Nobody has answered. What a child has asked for is over, what an adult has isn't.
    for (const [child, agreed] of [[alone, null], [young, OVER]] as const) {
      link(olga, child, 'child', OVER, agreed);
      link(gus, child, 'child', JUST_IN);
      link(nick, child, 'parent', 20 * OVER);
    }
    // The other way round there is one that isn't over.
    link(alone, adam, 'child', OVER);
    link(adam, alone, 'child', JUST_IN);
    // It waits for a guardian since then, however long ago it was asked for.
    link(mona, kid, 'parent', 2 * OVER, OVER);
    link(olga, kid, 'child', 2 * OVER, OVER);
    link(gus, kid, 'child', 2 * OVER, JUST_IN);
    link(nora, kid, 'parent', 2 * OVER, JUST_IN);
    // Who watches over them stays, and so does what is over for another reason.
    link(gina, kid, 'child', 2 * OVER, 2 * OVER, 'revoked');
    link(timo, world.person('watched'), 'child', 2 * OVER, 2 * OVER, 'active');
    link(pam, someone(world, 'watched'), 'child', 2 * OVER, 2 * OVER, 'active');
  },
  async tell(twin) {
    const { get, post, delete: remove, again, town, world } = twin;
    const { pam, mona, olga, nick, nora, adam, timo, kid, family } = town;
    const { gina, gus, alone, young } = family;
    const watched = someone(world, 'watched');
    const all = [pam, mona, olga, nick, nora, adam, timo, gina, gus, kid, alone, young, watched];
    const look = async () => {
      for (const who of all) await get(who, '/family/me');
    };
    await look();
    // What is over can't be taken back, denied or said yes to, and nobody hears of it.
    for (const [who, other] of [[olga, alone], [alone, adam], [adam, alone], [mona, kid], [kid, mona]] as const) await remove(who, `/family/links/${other.id}`);
    const inItsPlace = await handle(twin, young);
    await twin.change(`UPDATE parent_child_links SET created_at = created_at - interval '2 hours' WHERE child_id = ${young.id}`);
    await remove(young, `/family/links/${inItsPlace}`);
    for (const who of [mona, olga]) await post(pam, `/family/children/${kid.id}/guardians/${who.id}/accept`);
    for (const who of [mona, olga]) await remove(pam, `/family/children/${kid.id}/guardians/${who.id}`);
    for (const [who, other] of [[olga, alone], [olga, young], [kid, mona], [olga, kid], [gus, alone]] as const) await yes(twin, who, other.id);
    // They ask anew: the child by address, and the adults, also for what the child had asked for.
    for (const { email } of [olga, gus, nick, olga]) {
      again('family-link', 'family-parent-invite-child');
      await post(young, '/family/request-parent', { email });
    }
    for (const [who, child] of [[olga, young], [olga, alone], [mona, kid], [nora, kid]] as const) await post(who, '/family/links', { username: `${child.name}_${world.number}` });
    await look();
    for (const [who, other] of [[olga, young], [young, nick], [gus, young]] as const) await yes(twin, who, other.id);
    await yes(twin, kid, mona.id);
    for (const who of [gus, nora, mona]) await post(pam, `/family/children/${kid.id}/guardians/${who.id}/accept`);
    await look();
  },
};

/** What a child finds in the place of a guardian they have asked. */
const handle = async ({ get }: Twin, child: Person): Promise<string> =>
  ((await get(child, '/family/me')).json as { outgoingParentRequests: Array<{ id: string }> }).outgoingParentRequests[0]!.id;

const ending: Story = {
  name: 'family: everyone wants to be rid of everyone',
  more: links,
  async tell(twin) {
    const { get, delete: remove, town, world } = twin;
    const { gina, alone, almost, kim } = town.family;
    const all = [...everybody(town), town.otto, ...linked(world)];
    const pairs = world.tables.get('parent_child_links')!.map((one) => [one.parent_id, one.child_id].map((id) => all.find((who) => who.id === id)));
    // What stands in the place of the guardian a child has asked takes that
    // back, and only the child can.
    for (const child of [alone, almost]) {
      const one = await handle(twin, child);
      for (const who of [gina, kim, null, child, child]) await remove(who, `/family/links/${one}`);
      await get(child, '/family/me');
    }
    const kept = await handle(twin, kim);
    // Children first: what they can't end is still there for the guardians.
    for (const [guardian, child] of pairs) {
      if (!guardian || !child) continue;
      await remove(town.nora, `/family/links/${child.id}`);
      for (const [who, other] of [[child, guardian], [guardian, child], [child, guardian]] as const) await remove(who, `/family/links/${other.id}`);
    }
    for (const who of all) await get(who, '/family/me');
    await remove(kim, `/family/links/${kept}`);
    for (const other of [town.garden, town.nora.id, '1']) for (const who of [town.nora, town.bob, null]) await remove(who, `/family/links/${other}`);
    await remove(town.olga, `/family/links/${town.garden}`, { any: 'thing' }, { shaken: true });
  },
};

const FLAGS = ['canAddFriends', 'canRemoveFriends', 'allowVoice', 'allowVideo', 'allowStream', 'allowCreateGuild', 'allowJoinGuilds', 'allowMessaging', 'filterProfanity'];

/** Every child, as somebody else sees them, and a person who is none. */
const children = ({ family, kid, nora, garden }: Town) => [kid.id, family.kim.id, family.unsaid.id, family.toby.id, family.almost.id, family.grown.id, family.alone.id, family.tiny.id, family.young.id, nora.id, garden];

const limits: Story = {
  name: 'family: everyone says what a child may do',
  more(world, town) {
    const { family, kid, mona } = town;
    for (const child of [kid, family.alone, family.unsaid]) for (const guild_id of [town.lost, town.meadow, town.garden]) world.add('child_blocked_guilds', { child_id: child.id, guild_id });
    // Is the child of somebody and the guardian of somebody.
    world.add('parent_child_links', { parent_id: family.gus.id, child_id: mona.id, status: 'active' });
  },
  async tell({ get, patch, town }) {
    const { pam, kid, family } = town;
    const { gina, gil, unsaid, almost, kim } = family;
    // Nobody has said anything about this one yet.
    await get(pam, `/family/children/${almost.id}/restrictions`);
    for (const body of [{}, { dmPolicy: 'all' }] as Json[]) await patch(pam, `/family/children/${almost.id}/restrictions`, body);
    for (const who of [...everybody(town), null]) {
      for (const child of children(town)) {
        await get(who, `/family/children/${child}/restrictions`);
        await patch(who, `/family/children/${child}/restrictions`, { allowVoice: false, dmPolicy: 'none' });
      }
      await get(who, '/family/me');
    }
    for (const name of FLAGS) for (const value of [false, true]) await patch(pam, `/family/children/${kid.id}/restrictions`, { [name]: value });
    for (const dmPolicy of ['all', 'friends', 'none', 'nobody', '', 'All']) await patch(pam, `/family/children/${kid.id}/restrictions`, { dmPolicy });
    // Two of them, one after the other.
    for (const who of [gina, gil, gina]) await patch(who, `/family/children/${kim.id}/restrictions`, { allowStream: who === gil, allowVoice: true });
    for (const who of [gina, gil]) await get(who, `/family/children/${kim.id}/restrictions`);
    await get(pam, `/family/children/${unsaid.id}/restrictions`, { shaken: true });
    await patch(pam, `/family/children/${unsaid.id}/restrictions`, { ...Object.fromEntries(FLAGS.map((name) => [name, true])), dmPolicy: 'friends', filterProfanity: false }, { shaken: true });
    for (const child of [kid, unsaid, almost, kim]) await get(child, '/family/me');
  },
};

const words: Story = {
  name: 'family: everyone listens for words',
  more(world, { kid, family }) {
    for (const word of ['drugs', 'é "x"', 'zoo', 'Äpfel', 'a', '_', 'B']) for (const child of [kid, family.alone, family.unsaid]) world.add('child_watch_words', { child_id: child.id, word });
  },
  async tell({ get, post, delete: remove, town }) {
    const { pam, kid, family } = town;
    const [mine, no] = [`/family/children/${kid.id}/watch-words`, `/family/children/${family.unsaid.id}/watch-words`];
    for (const who of [...everybody(town), null]) {
      for (const child of children(town)) {
        const list = `/family/children/${child}/watch-words`;
        await get(who, list);
        await post(who, list, { word: `heard by ${who?.name}` });
        await remove(who, `${list}?word=drugs`);
      }
    }
    const long = 'x'.repeat(64);
    for (const word of ['one', 'One, TWO ,, two,\u00a0three\u2003,\ufeff', ',', ' , ', ' ', '\u200b', long, `${long}x`, `${long}x, short`, ' '.repeat(80) + 'y', '🌷'.repeat(32), `${'🌷'.repeat(32)}x`, 'İ', 'ΟΔΟΣ,ΟΔΟΣΑ', 'ẞ', '\ud83c', 'a\u0000b', 'z'.repeat(512), 'z,'.repeat(256), 'z'.repeat(513), Array.from({ length: 200 }, (_, i) => i).join()]) await post(pam, mine, { word });
    await get(pam, mine);
    for (const word of ['ONE', '%20two%20', 'three', long, `${long}x`, '%F0%9F%8C%B7'.repeat(32), '%F0%9F%8C%B7'.repeat(33), 'i%CC%87', '%CE%BF%CE%B4%CE%BF%CF%82', '%C3%9F', '%', '%00', '%FF', '_', 'nothing', 'a&word=b', 'b+c']) await remove(pam, `${mine}?word=${word}`);
    await get(pam, no, { shaken: true });
    await post(pam, no, { word: 'shaken, not stirred' }, { shaken: true });
    await remove(pam, `${no}?word=shaken`, { any: 'thing' }, { shaken: true });
  },
};

const tooMany: Story = {
  name: 'family: a guardian listens for too many words',
  more(world, { kid, family }) {
    // The second from before there was an end to it.
    for (const [child, words] of [[family.unsaid, 490], [kid, 501]] as const) for (let n = 0; n < words; n++) world.add('child_watch_words', { child_id: child.id, word: `word ${n}` });
  },
  async tell({ get, post, delete: remove, town }) {
    const { pam, kid, family } = town;
    const [both, mine] = [`/family/children/${family.unsaid.id}/watch-words`, `/family/children/${kid.id}/watch-words`];
    const words = (from: number, to: number) => Array.from({ length: to - from }, (_, n) => `word ${from + n}`).join();
    // All or none. What is there already takes no room.
    for (const word of [words(490, 499), words(499, 501), 'word 499', 'one more', 'word 0, WORD 1']) for (const who of [pam, family.gus]) await post(who, both, { word });
    await remove(pam, `${both}?word=word%200`);
    for (const word of ['one more', 'word 0']) await post(family.gus, both, { word });
    for (let n = 0; n < 2; n++) {
      await post(pam, mine, { word: 'word 0' });
      await remove(pam, `${mine}?word=word%20500`);
    }
    for (const list of [both, mine]) await get(pam, list);
  },
};

export default [asking, tooOften, accepting, second, late, ending, limits, words, tooMany] satisfies Story[];
