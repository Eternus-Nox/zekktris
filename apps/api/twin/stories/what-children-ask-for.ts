import type { Json } from '../json';
import type { Row } from '../side';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';
import { codeOf, open, servers } from './joining';
import { someone } from './small-changes-of-servers';
import { everybody } from './what-guardians-see';

const [MINUTE, HOUR] = [60_000, 3_600_000];
const MONTH = 30 * 24 * HOUR;
const [friend, server] = ['/family/requests/friend', '/family/requests/guild'];

/** What a child has asked their guardians for. */
const asks = (world: World, child: Person, kind: 'friend' | 'guild', more: Row): string =>
  world.add('child_requests', { id: world.id(), child_id: child.id, type: kind, created_at: world.at(-MINUTE), ...more }).id;
const requests = (world: World, child: Person) => world.tables.get('child_requests')!.filter((one) => one.child_id === child.id).map((one) => String(one.id));

const asking: Story = {
  name: 'family: everyone asks for a friend and for a server',
  more(world, town) {
    Object.assign(world.tables.get('child_restrictions')!.find((one) => one.child_id === town.kid.id)!, { can_add_friends: false });
  },
  async tell({ get, post, again, town }) {
    const { mona, nick, dan, ban, bob, kid, pam, garden, invites, family } = town;
    for (const who of [...everybody(town), family.toby, family.grown, family.almost, null]) {
      await post(who, friend, { targetId: mona.id, note: 'She is "nice" 🌷' });
      await post(who, server, { inviteCode: invites[0]!, note: '' });
    }
    // Whoever it is, their guardian will see.
    for (const targetId of [nick.id, dan.id, ban.id, bob.id, pam.id, kid.id, garden, '1', mona.id]) await post(kid, friend, { targetId });
    for (const inviteCode of [...invites, 'x', ' ', 'é', '\u0000', 'x'.repeat(64), 'x'.repeat(65), '🌷'.repeat(32), '']) await post(kid, server, { inviteCode });
    again('family-request');
    for (const note of ['x'.repeat(280), 'x'.repeat(281), '🌷'.repeat(140), `${'🌷'.repeat(140)}x`, '\u0000', null, 7]) {
      await post(kid, friend, { targetId: nick.id, note });
      await post(kid, server, { inviteCode: invites[0]!, note });
    }
    await post(kid, friend, { targetId: nick.id, note: 'once more' }, { shaken: true, fresh: ['family-request'] });
    await post(family.unsaid, server, { inviteCode: invites[0]!, note: 'once more' }, { shaken: true, fresh: ['family-request'] });
    for (const who of [...everybody(town), null]) await get(who, '/family/requests');
    await get(pam, '/family/requests', { shaken: true });
  },
};

/** For somebody of every kind, and for some twice. */
function friends(world: World, town: Town): string[] {
  const { kid, olga, adam, mona, nick, nora, pete, timo, otto, bea, dan, ban, bob, pam, mute, family } = town;
  const between = (one: Person, other: Person, type: string) => world.add('relationships', { user_id: one.id, target_id: other.id, type, created_at: world.at(-MINUTE) });
  between(kid, adam, 'blocked');
  between(mona, kid, 'blocked');
  // Two who have asked them. The last one took it back, on one side only.
  for (const other of [pete, otto]) {
    between(other, kid, 'outgoing_request');
    between(kid, other, 'incoming_request');
  }
  between(family.gina, kid, 'incoming_request');
  between(kid, mute, 'incoming_request');
  // Asked already, friends already, and more than one of the same moment.
  const ofKid = [olga, nora, timo, nick, bea, adam, mona, pete, otto, family.gina, mute, dan, ban, bob, pam, kid, family.kim, olga].map((other, n) =>
    asks(world, kid, 'friend', { target_user_id: other.id, note: n % 3 ? null : `${n} "é"`, created_at: world.at(-MINUTE * (n % 4)) }),
  );
  // From before there had to be somebody.
  ofKid.push(asks(world, kid, 'friend', {}));
  for (const status of ['approved', 'denied']) ofKid.push(asks(world, kid, 'friend', { target_user_id: nora.id, status, resolved_at: world.at(-MINUTE) }));
  world.turn('child_requests');
  return ofKid;
}

const answering: Story = {
  name: 'family: everyone answers what a child asks for',
  more(world, town) {
    const { nora, timo, invites, garden, family } = town;
    // Of a child whose guardian isn't one any more, or not yet, or whose child is of age.
    for (const child of [town.kid, family.kim, family.unsaid, family.toby, family.almost, family.grown, family.alone, family.tiny, nora]) {
      for (const target of [timo, town.olga]) asks(world, child, 'friend', { target_user_id: target.id });
      asks(world, child, 'guild', { guild_id: garden, invite_code: invites[0] });
    }
  },
  async tell({ get, post, town, world }) {
    const { pam, kid, nora, garden, family } = town;
    const all = [kid, family.kim, family.unsaid, family.toby, family.almost, family.grown, family.alone, family.tiny, nora];
    for (const who of [...everybody(town).toReversed(), family.toby, null]) {
      await get(who, '/family/requests');
      for (const child of all) {
        const [first, second, third] = requests(world, child) as [string, string, string];
        await post(who, `/family/requests/${first}/approve`);
        await post(who, `/family/requests/${second}/deny`);
        await post(who, `/family/requests/${second}/approve`);
        await post(who, `/family/requests/${third}/approve`);
        await post(who, `/family/requests/${third}/deny`);
      }
      await get(who, '/family/requests');
    }
    for (const what of ['approve', 'deny']) await post(pam, `/family/requests/${garden}/${what}`);
  },
};

const befriending: Story = {
  name: 'family: a guardian says yes to every friend',
  more: friends,
  async tell({ get, post, town, world }) {
    const { pam, kid, olga, mona, pete, otto, nick, bea, mute, family } = town;
    await get(pam, '/family/requests');
    for (const id of requests(world, kid)) for (let times = 0; times < 2; times++) await post(pam, `/family/requests/${id}/approve`);
    for (const who of [kid, olga, mona, pete, otto, nick, bea, mute, family.gina]) await get(who, '/users/@me/relationships');
    // Those that couldn't be are still there to say no to.
    await get(pam, '/family/requests');
    for (const id of requests(world, kid)) await post(pam, `/family/requests/${id}/deny`);
    await get(pam, '/family/requests');
    for (const what of ['approve', 'deny']) await post(pam, `/family/requests/${requests(world, kid)[0]}/${what}`, { any: 'thing' }, { shaken: true });
  },
};

const letting: Story = {
  name: 'family: a guardian says yes to every server',
  more(world, town) {
    open(world, town);
    const { kid, stan, garden, meadow, lost, invites, family } = town;
    const { closed, half, warm, strict, gate, hall } = servers(world);
    for (const child of [kid, family.unsaid]) world.add('bans', { guild_id: half, user_id: child.id, moderator_id: stan.id, created_at: world.at(-MINUTE) });
    // By the server, whatever has become of the invite.
    for (const guild_id of [garden, meadow, lost, ...Object.values(servers(world)), warm!]) asks(world, kid, 'guild', { guild_id, invite_code: 'gone', note: 'please' });
    // From before that was written down, or because it was over already.
    const invite = (name: string, guild_id: string | undefined, more: Row) =>
      world.add('invites', { code: codeOf(world, name), guild_id, channel_id: guild_id, created_at: world.at(-MINUTE), ...more }).code as string;
    const over = [invite('all gone', gate, { max_uses: 1, uses: 1 }), invite('too late', hall, { expires_at: world.at(-MINUTE) }), invite('for nobody', half, { expires_at: world.at(-MINUTE) })];
    for (const invite_code of [...over, invite('last', closed, { max_uses: 1 }), ...invites, ...Object.keys(servers(world)).map((name) => codeOf(world, name)), 'gone', codeOf(world, 'strict')]) asks(world, family.unsaid, 'guild', { invite_code });
    asks(world, family.unsaid, 'guild', {});
    // They were there before.
    world.member(warm!, family.unsaid);
    world.add('read_states', { user_id: kid.id, channel_id: world.channel(strict!, 'guild_text', 'read', { last_message_id: '7' }), last_message_id: '5', mention_count: 2, updated_at: world.at(-HOUR) });
  },
  async tell({ get, post, delete: remove, town, world }) {
    const { pam, kid, stan, olga, garden, meadow, family } = town;
    const all = [...requests(world, kid), ...requests(world, family.unsaid)];
    await get(pam, '/family/requests');
    for (const id of all) for (let times = 0; times < 2; times++) await post(pam, `/family/requests/${id}/approve`);
    const { half, warm, strict, hall } = servers(world);
    for (const child of [kid, family.unsaid]) {
      await get(child, '/guilds');
      for (const server of [warm, strict, half]) for (const what of ['', '/channels', '/members']) await get(child, `/guilds/${server}${what}`);
      await get(child, '/users/@me/read-states');
      await remove(stan, `/guilds/${half}/bans/${child.id}`);
    }
    for (const server of Object.values(servers(world))) for (const what of ['/invites', '/audit-log', '/members']) await get(stan, `/guilds/${server}${what}`);
    for (const what of ['/invites', '/members']) for (const server of [garden, meadow]) await get(olga, `/guilds/${server}${what}`);
    // What couldn't be before.
    await get(pam, '/family/requests');
    for (const id of all) await post(pam, `/family/requests/${id}/approve`);
    await get(pam, '/family/requests');
    // Greeted, and gone again.
    await post(kid, `/guilds/${hall}/leave`);
    for (const id of all) await post(pam, `/family/requests/${id}/deny`);
  },
};

/** What a guardian or the child itself has blocked for it, and one that has
 *  blocked the child. */
const blocked: Story = {
  name: 'family: a guardian says yes to what is blocked',
  more(world, town) {
    open(world, town);
    const { adam, mona, timo, olga, pam, stan, garden, meadow, lost, family } = town;
    const { kim, unsaid } = family;
    const { hall, half, gate, warm } = servers(world);
    for (const [one, other] of [[kim, adam], [mona, kim], [kim, timo], [timo, kim], [unsaid, pam]] as const) world.add('relationships', { user_id: one.id, target_id: other.id, type: 'blocked', created_at: world.at(-MINUTE) });
    for (const guild_id of [hall, half, gate, garden, lost]) for (const child of [kim, unsaid]) world.add('child_blocked_guilds', { child_id: child.id, guild_id });
    world.add('bans', { guild_id: half, user_id: kim.id, moderator_id: stan.id, created_at: world.at(-MINUTE) });
    world.member(garden, kim);
    world.add('invites', { code: codeOf(world, 'too late'), guild_id: gate, channel_id: gate, expires_at: world.at(-MINUTE), created_at: world.at(-MINUTE) });
    for (const child of [kim, unsaid]) {
      for (const { id } of [adam, mona, timo, olga, pam]) asks(world, child, 'friend', { target_user_id: id });
      for (const guild_id of [hall, half, garden, meadow, lost, warm]) asks(world, child, 'guild', { guild_id, invite_code: 'gone' });
      for (const name of ['hall', 'gate', 'too late', 'nowhere']) asks(world, child, 'guild', { invite_code: codeOf(world, name) });
    }
    asks(world, kim, 'guild', {});
  },
  async tell({ get, post, again, town, world }) {
    const { pam, stan, family } = town;
    const { gina, gil, gus, kim, unsaid } = family;
    const { hall, warm } = servers(world);
    const all = [...requests(world, kim), ...requests(world, unsaid)];
    for (const who of [gina, gus]) await get(who, '/family/requests');
    // The apps from before that send no body. Whatever isn't `true` lifts nothing.
    const bodies: Json[] = [{}, [], 'x', { unblock: false }, { unblock: null }, { unblock: 'true' }, { unblock: 1 }];
    for (const body of [undefined, ...bodies]) {
      for (const id of [requests(world, kim)[0], requests(world, kim)[5]]) await post(gina, `/family/requests/${id}/approve`, body);
    }
    for (const who of [stan, pam, gina]) for (const id of all) await post(who, `/family/requests/${id}/approve`);
    for (const who of [gina, gus, gil]) for (const id of all) {
      again('friend-request', 'guild-join');
      await post(who, `/family/requests/${id}/approve`, { unblock: true });
    }
    for (const [child, guardian] of [[kim, gil], [unsaid, pam]] as const) {
      for (const what of ['/guilds', '/users/@me/relationships', '/family/me']) await get(child, what);
      await get(guardian, '/family/requests');
      for (const what of ['guilds', 'friends', 'restrictions']) await get(guardian, `/family/children/${child.id}/${what}`);
    }
    for (const what of ['/members', '/audit-log']) await get(stan, `/guilds/${hall}${what}`);
    // Blocked again by the other one: out again.
    await post(gil, `/family/children/${kim.id}/blocked-guilds`, { guildId: warm! });
    await get(gina, `/family/children/${kim.id}/guilds`);
    const [first] = requests(world, kim);
    await post(gil, `/family/requests/${first}/approve`, { unblock: true }, { shaken: true, fresh: ['friend-request', 'guild-join'] });
  },
};

const tooMuch: Story = {
  name: 'family: a child asks for too much',
  more(world, town) {
    // From before there was an end to it.
    const [patient, eager] = [world.person('patient'), world.person('eager')];
    world.add('parent_child_links', { parent_id: patient.id, child_id: eager.id, status: 'active' });
    for (let n = 0; n < 310; n++) asks(world, eager, 'friend', { target_user_id: town.mona.id, created_at: world.at(-MINUTE * (310 - n)) });
    for (let n = 0; n < 48; n++) asks(world, town.family.unsaid, n % 2 ? 'friend' : 'guild', n % 2 ? { target_user_id: town.mona.id } : { guild_id: town.garden });
  },
  async tell({ get, post, town, world }) {
    const { kid, pam, mona, nora, invites, family } = town;
    // What is no request at all doesn't count, and what can't be does.
    for (let n = 0; n < 36; n++) await (n % 3 ? post(kid, n % 2 ? friend : server, { targetId: mona.id, inviteCode: invites[0]! }) : post(kid, friend, {}));
    for (let n = 0; n < 32; n++) await post(nora, server, { inviteCode: invites[0]! });
    // Others may still, until 50 wait for an answer.
    for (let n = 0; n < 3; n++) for (const what of [friend, server]) await post(family.unsaid, what, { targetId: mona.id, inviteCode: 'x' });
    await get(pam, '/family/requests');
    const [first, second] = requests(world, family.unsaid);
    await post(pam, `/family/requests/${first}/deny`);
    await post(pam, `/family/requests/${second}/approve`);
    for (let n = 0; n < 3; n++) await post(family.unsaid, server, { inviteCode: 'x' });
    await get(someone(world, 'patient'), '/family/requests');
  },
};

const tooLate: Story = {
  name: 'family: what a child asked for more than 30 days ago',
  more(world, { mona, olga, meadow, family: { unsaid } }) {
    for (const created_at of [world.at(HOUR - MONTH), world.at(-HOUR - MONTH)]) {
      asks(world, unsaid, 'friend', { target_user_id: mona.id, created_at });
      asks(world, unsaid, 'guild', { guild_id: meadow, created_at });
      for (let n = 0; n < 47; n++) asks(world, unsaid, 'friend', { target_user_id: olga.id, created_at });
    }
  },
  async tell({ get, post, town, world }) {
    const { pam, mona, family: { unsaid } } = town;
    const all = requests(world, unsaid);
    const [toMona, toMeadow] = all;
    await get(pam, '/family/requests');
    for (const late of all.slice(49, 51)) for (const answer of ['deny', 'approve']) await post(pam, `/family/requests/${late}/${answer}`);
    // 49 still wait for an answer.
    for (let n = 0; n < 2; n++) await post(unsaid, friend, { targetId: mona.id });
    await post(pam, `/family/requests/${toMona}/approve`);
    await post(pam, `/family/requests/${toMeadow}/deny`);
    await get(pam, '/family/requests');
  },
};

const tooManyYeses: Story = {
  name: 'family: a guardian says yes too often',
  more(world, town) {
    for (let n = 0; n < 32; n++) {
      asks(world, town.kid, 'friend', { target_user_id: world.person(`friend${n}`).id });
      asks(world, town.kid, 'guild', { guild_id: world.guild(`Court ${n}`, town.stan) });
    }
    // The last is one that can't be.
    asks(world, town.kid, 'friend', { target_user_id: town.kid.id });
    asks(world, town.kid, 'guild', { guild_id: town.lost });
    // From before there had to be something.
    for (const kind of ['friend', 'guild'] as const) asks(world, town.kid, kind, {});
  },
  async tell({ get, post, town, world }) {
    const { kid, pam, timo, invites } = town;
    for (const id of requests(world, kid)) await post(pam, `/family/requests/${id}/approve`);
    await get(pam, '/family/requests');
    // It counts like what the child does itself.
    await post(kid, '/users/@me/relationships/friends', { targetId: timo.id });
    await post(kid, `/invites/${invites[0]}`);
  },
};

const gone: Story = {
  name: 'family: a yes for a server that the child has left',
  more(world, town) {
    open(world, town);
    const { kid, family, stan, garden } = town;
    const { hall, strict, gate, half } = servers(world);
    for (const child of [kid, family.unsaid]) {
      for (const guild_id of [hall, strict, gate, half]) for (let n = 0; n < 3; n++) asks(world, child, 'guild', { guild_id });
      asks(world, child, 'guild', { guild_id: hall, status: 'denied', resolved_at: world.at(-MINUTE) });
      asks(world, child, 'guild', { invite_code: codeOf(world, 'hall') });
      asks(world, child, 'friend', { target_user_id: stan.id });
      asks(world, child, 'guild', { guild_id: garden });
    }
    // It has asked for what it had already.
    world.member(half!, kid);
  },
  async tell({ get, post, delete: remove, put, town, world }) {
    const { pam, kid, stan } = town;
    const { hall, strict, gate, half } = servers(world);
    const all = requests(world, kid);
    const yes = async (...ids: Array<string | undefined>) => {
      for (const id of ids) await post(pam, `/family/requests/${id}/approve`);
    };
    // Thrown out, gone by itself, banned before it was in, and in it all the time.
    await yes(all[0], all[3]);
    await remove(stan, `/guilds/${hall}/members/${kid.id}`);
    await post(kid, `/guilds/${strict}/leave`);
    await put(stan, `/guilds/${gate}/bans/${kid.id}`, {});
    await remove(stan, `/guilds/${gate}/bans/${kid.id}`);
    await remove(stan, `/guilds/${half}/members/${kid.id}`);
    await get(pam, '/family/requests');
    await yes(...all);
    await get(kid, '/guilds');
    for (const server of [hall, strict, gate, half]) await get(stan, `/guilds/${server}/members`);
    // What it asks for from now on counts.
    await post(kid, '/family/requests/guild', { inviteCode: codeOf(world, 'strict') });
    await get(pam, '/family/requests');
  },
};

const punished: Story = {
  name: 'family: guardians and children who are banned or muted here',
  more(world, { mute, hush, ban, pam, mona, nora, bea, stan }) {
    const courts = [0, 1, 2].map((n) => world.guild(`Court ${n}`, stan));
    for (const [name, guardians, more] of [
      ['one', [mute, hush], {}],
      ['two', [ban, pam], {}],
      ['silent', [pam], { muted_at: world.at(-MINUTE) }],
      ['barred', [pam], { banned_at: world.at(-MINUTE) }],
    ] as const) {
      const child = world.person(name, more);
      for (const { id } of guardians) world.add('parent_child_links', { parent_id: id, child_id: child.id, status: 'active' });
      world.add('child_restrictions', { child_id: child.id, can_add_friends: false, allow_join_guilds: false });
      for (const [n, { id }] of [mona, nora, bea].entries()) {
        asks(world, child, 'friend', { target_user_id: id });
        asks(world, child, 'guild', { guild_id: courts[n]! });
      }
    }
  },
  async tell({ get, post, patch, delete: remove, town, world }) {
    const { mute, hush, ban, pam, timo, garden, invites } = town;
    const all = ['one', 'two', 'silent', 'barred'].map((name) => someone(world, name));
    for (const who of [ban, mute, hush, pam]) {
      await get(who, '/family/requests');
      for (const { id } of all) {
        const child = `/family/children/${id}`;
        await patch(who, `${child}/restrictions`, { allowVoice: false });
        await post(who, `${child}/watch-words`, { word: who.name });
        await post(who, `${child}/blocked-users`, { userId: timo.id });
        await post(who, `${child}/blocked-guilds`, { guildId: garden });
        for (const what of ['restrictions', 'watch-words', 'flags', 'friends', 'guilds', 'channels']) await get(who, `${child}/${what}`);
      }
    }
    for (const child of all) {
      for (const what of [friend, server]) await post(child, what, { targetId: timo.id, inviteCode: invites[0]! });
      // Another one of them is the first each time.
      for (const [n, id] of requests(world, child).entries()) for (const who of [mute, hush, ban, pam].slice(n % 2)) await post(who, `/family/requests/${id}/${n < 4 ? 'approve' : 'deny'}`);
      for (const what of ['/family/me', '/guilds', '/users/@me/relationships']) await get(child, what);
    }
    for (const who of [ban, mute, hush, pam]) for (const child of all) await remove(who, `/family/links/${child.id}`);
    for (const child of all) await get(child, '/family/me');
  },
};

export default [asking, answering, befriending, letting, blocked, tooMuch, tooLate, tooManyYeses, gone, punished] satisfies Story[];
