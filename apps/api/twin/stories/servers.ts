import type { Json } from '../json';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';
import { clerk, everyone, made } from './small-changes-of-servers';

const NAMES = [' é "x" ', ' ', '', 'x', 'xy', ' x ', 'x'.repeat(100), 'x'.repeat(101), '🌷', '🌷'.repeat(50), '🌷'.repeat(51), 'a\nb', 'a\u0007b', 'a\u200bb\u202e', '\u200b\u200b', 'everyone', '@here'];
const ABOUT = ['', ' ', ' é\n"x" ', 'a\u202eb\u200b', 'x'.repeat(300), 'x'.repeat(301), `${'x'.repeat(300)}\u200b`, null];
const PICTURES = [null, '', 'x', '/cdn/', '/cdn/x', '/CDN/1/a.png', ' /cdn/1/a.png', '/cdn/1/a b.png', '//cdn/1', 'https://example.test/a.png', `/cdn/${'x'.repeat(2043)}`, `/cdn/${'x'.repeat(2044)}`];
/** What `of` says about someone else is about them. */
const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;
/** Right before a server gets its owner. */
const ownerGoes = (when: string) => [when, 'UPDATE users SET deleted_at = now() WHERE id = NEW.owner_id; RETURN NEW'] as const;
const idOf = (json: Json | undefined): string | undefined => (json as { guild?: { id: string } } | undefined)?.guild?.id;

const making: Story = {
  name: 'servers: everyone makes one',
  async tell({ get, post, again, meanwhile, town }) {
    const { olga, nick, mona } = town;
    for (const [n, who] of everyone(town).entries()) {
      const id = idOf((await post(who, '/guilds', { name: `of ${who.name}`, ...(n % 2 ? { description: 'é "x"', iconUrl: '/cdn/1/a.png' } : {}) })).json);
      if (id) for (const what of ['', '/channels', '/roles', '/members', '/audit-log']) await get(who, `/guilds/${id}${what}`);
    }
    for (const wrong of [...NAMES.map((name) => ({ name })), ...ABOUT.map((description) => ({ name: 'xy', description })), ...PICTURES.map((iconUrl) => ({ name: 'xy', iconUrl }))]) {
      again('guild-create');
      await post(nick, '/guilds', wrong);
    }
    await post(mona, '/guilds', { name: 'Shaken', description: 'And stirred', iconUrl: null }, { shaken: true });
    for (let n = 0; n < 22; n++) await post(olga, '/guilds', { name: `Nr. ${n}` });
    again('guild-create');
    await meanwhile(...ownerGoes('INSERT ON guilds'), () => post(mona, '/guilds', { name: 'Too late' }));
    for (const who of [olga, nick, mona]) await get(who, '/guilds');
  },
};

const changing: Story = {
  name: 'servers: everyone changes one',
  more(world, town) {
    const garden = row(world, 'guilds', town.garden);
    Object.assign(garden, { icon_url: world.picture(), banner_url: world.picture() });
    // Somebody likes it, too.
    row(world, 'users', town.nick.id).avatar_url = garden.banner_url;
    for (const who of Object.values(town.family)) world.member(town.garden, who, [], { membership_state: 'pending' });
  },
  async tell({ get, patch, town, world }) {
    const { garden, meadow, lost, olga, mona, nick, channels, area, thread } = town;
    for (const [n, who] of everyone(town).entries()) {
      for (const server of [garden, meadow, lost]) await patch(who, `/guilds/${server}`, { name: `by ${who.name}`, ...(n % 3 ? {} : { description: null }) });
      await get(who, `/guilds/${garden}`);
    }
    await patch(olga, '/guilds/7', { name: 'Nothing' });
    const keeper = clerk(town, 'manage_guild');
    const own = `/guilds/${garden}`;
    const change = async (...changes: object[]) => {
      for (const one of changes) await patch(keeper, own, one as Json);
    };
    await change({}, ...NAMES.map((name) => ({ name })), ...ABOUT.map((description) => ({ description })), { name: 'Garden', description: 'And more', unknown: 1 });
    // One picture after the other, and again the one there is.
    const [first, second] = [world.picture(), world.picture()];
    await change({ iconUrl: '/cdn/7/a.png' }, { iconUrl: '/cdn/7/b.png' }, { iconUrl: first }, { bannerUrl: first }, { iconUrl: second }, { iconUrl: null, bannerUrl: null }, ...PICTURES.map((iconUrl) => ({ iconUrl })), ...PICTURES.map((bannerUrl) => ({ bannerUrl })));
    for (const field of ['systemChannelId', 'afkChannelId', 'welcomeChannelId']) {
      for (const channel of [channels.general, channels.voice, channels.stage, channels.gone, channels.goneVoice, channels.club, area, thread, made(world, 'channels', 'guild_id', meadow)[0]!, town.dms.open, '7', '0', null]) await change({ [field]: channel });
    }
    await change({ systemChannelId: channels.general, afkChannelId: channels.voice, welcomeChannelId: channels.general }, { systemChannelId: channels.voice, afkChannelId: channels.general, welcomeChannelId: '7' }, { afkChannelId: channels.general, welcomeChannelId: '7', name: '' });
    for (const field of ['afkTimeoutSeconds', 'minAccountAgeMinutes', 'joinRateLimitCount', 'joinRateLimitSeconds']) {
      for (const value of [-1, 0, 1, 59, 60, 1000, 1001, 3600, 3601, 86_400, 86_401, 525_600, 525_601, 1.5, '60', null]) await change({ [field]: value });
    }
    for (const field of ['welcomeMessageEnabled', 'requireVerifiedEmail', 'raidModeEnabled']) await change({ [field]: true }, { [field]: false }, { [field]: null }, { [field]: 'true' });
    for (const text of ['Hi {user}', '', ' ', null, 'a\u0000b', 'a\u0001b\n\tc\u0085', 'a\u200b\u202e\ufeff\u2060b\u2066', 'x'.repeat(1000), 'x'.repeat(1001), `${'x'.repeat(1000)}\u200b`, '🌷'.repeat(500)]) await change({ welcomeMessageTemplate: text }, { rulesContent: text });
    await change({ rulesContent: 'x'.repeat(10_000) }, { rulesContent: 'x'.repeat(10_001) });
    for (const who of [olga, nick]) for (const what of ['', '/members', '/onboarding/stats']) await get(who, `/guilds/${garden}${what}`);
    const all = {
      name: 'All of it', description: 'Everything', iconUrl: '/cdn/8/a.png', bannerUrl: '/cdn/8/b.png', systemChannelId: channels.general, afkChannelId: channels.voice, afkTimeoutSeconds: 60, welcomeChannelId: channels.general, welcomeMessageEnabled: true, welcomeMessageTemplate: 'Hi',
      rulesContent: 'Be kind', minAccountAgeMinutes: 5, requireVerifiedEmail: true, raidModeEnabled: false, joinRateLimitCount: 10, joinRateLimitSeconds: 60,
    };
    await patch(mona, `/guilds/${meadow}`, all, { shaken: true });
    for (const [who, server] of [[olga, garden], [mona, meadow]] as const) await get(who, `/guilds/${server}/audit-log?limit=100`);
  },
};

const letIn: Story = {
  name: 'servers: the rules go, and everyone who waits is let in',
  more(world, town) {
    for (const who of Object.values(town.family)) world.member(town.garden, who, [], { membership_state: 'pending', joined_at: world.at(-world.tables.get('users')!.length * 1000) });
  },
  async tell({ get, patch, town }) {
    const { garden, meadow, olga, mona, pete, family } = town;
    const rules = (server: string, rulesContent: string | null) => patch(server === garden ? olga : mona, `/guilds/${server}`, { rulesContent });
    // There never were any here.
    await rules(garden, null);
    await rules(garden, 'Be kind');
    for (const who of [pete, family.kim]) await get(who, `/guilds/${garden}/members/${who.id}`);
    for (const text of [' ', null, 'Be kind', '\n']) await rules(meadow, text);
    await rules(garden, '');
    await get(olga, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/audit-log`);
  },
};

/** A server with a bit of everything in it, some of it on the disk. */
export function furnish(world: World, town: Town, server: string, owner: Person): void {
  const { garden, nick, nora, mona, kid } = town;
  const general = world.channel(server, 'guild_text', 'general');
  const talk = world.channel(server, 'guild_voice', 'Talk');
  if (server !== garden && owner !== nora) world.member(server, nora);
  const picture = world.id();
  world.attachment(world.message(general, nora, 'look'), 'a.png', { id: picture, url: world.picture(picture) });
  world.add('guild_emojis', { id: world.id(), guild_id: server, name: 'own', url: world.picture(), created_at: world.at(0) });
  world.add('reports', { id: world.id(), guild_id: server, reporter_id: nick.id, target_type: 'user', target_user_id: owner.id, reason: 'spam', created_at: world.at(0) });
  if (server !== garden) return;
  Object.assign(row(world, 'guilds', garden), { icon_url: world.picture(), banner_url: world.picture() });
  world.tables.get('guild_members')!.find((one) => one.guild_id === garden && one.user_id === mona.id)!.avatar_url = world.picture();
  for (const table of ['stickers', 'webhooks']) world.tables.get(table)!.find((one) => one.guild_id === garden)![table === 'stickers' ? 'url' : 'avatar_url'] = world.picture();
  // Who sees it there goes on seeing it.
  row(world, 'users', kid.id).avatar_url = row(world, 'guilds', garden).banner_url;
  for (const kind of ['guild_self_delete', 'mass_join']) world.add('security_events', { id: world.id(), kind, guild_id: garden, channel_id: talk, detail: 'before', created_at: world.at(0) });
}

const deleting: Story = {
  name: 'servers: everyone deletes one',
  more(world, town) {
    for (const who of everyone(town)) furnish(world, town, world.guild(`Own of ${who.name}`, who), who);
    furnish(world, town, town.garden, town.olga);
    // More than go at once, and some belong to others.
    const { garden, nick, nora, mona } = town;
    const long = world.channel(garden, 'guild_text', 'long');
    let last = world.message(long, nick, 'the first');
    for (let n = 0; n < 1100; n++) {
      last = world.message(long, n % 2 ? nick : nora, `number ${n}`, { ...(n % 5 ? {} : { type: 'reply', reply_to_id: last }), ...(n % 7 ? {} : { deleted_at: world.at(-1000) }) });
      if (n % 100) continue;
      const file = world.id();
      world.attachment(last, 'a.png', { id: file, url: world.picture(file) });
      world.react(last, '👍', nick, mona);
      world.message(world.channel(garden, 'public_thread', `about ${n}`, { parent_id: long, parent_message_id: last }), nora, 'in there');
    }
    // Somebody waits to be let in, and a webhook has written.
    world.message(long, null, 'news', { webhook_id: town.hook, author_override_name: 'News', author_override_avatar: world.picture() });
  },
  async tell({ get, post, patch, delete: remove, livekitSays, town, world }) {
    const { garden, meadow, lost, olga, mona, nick, bea, channels, invites } = town;
    for (const who of everyone(town)) {
      if (who !== olga) await remove(who, `/guilds/${garden}`);
      for (const server of [lost, '7', made(world, 'guilds', 'owner_id', who.id).find((id) => ![garden, meadow, lost].includes(id))!]) await remove(who, `/guilds/${server}`);
      await get(who, '/guilds');
    }
    await remove(nick, `/guilds/${meadow}`, undefined, { shaken: true });
    livekitSays('not_found');
    await remove(olga, `/guilds/${garden}`);
    await remove(olga, `/guilds/${garden}`);
    await patch(olga, `/guilds/${garden}`, { name: 'Still there' });
    for (const who of [olga, bea]) await post(who, `/invites/${invites[0]}`);
    await post(olga, `/guilds/${garden}/channels`, { name: 'one more', type: 'guild_text' });
    await patch(olga, `/channels/${channels.general}`, { name: 'still-there' });
    for (const who of [nick, mona, olga]) for (const what of ['/guilds', `/channels/${town.channels.general}/messages`]) await get(who, what);
    await remove(mona, `/guilds/${meadow}`);
    await get(nick, '/users/@me/events');
  },
};

const handing: Story = {
  name: 'servers: everyone hands one over',
  more(world, town) {
    for (const who of everyone(town)) if (who !== town.nora) world.member(world.guild(`Own of ${who.name}`, who), town.nora);
    world.guild('Own of nora', town.nora);
    // Of a guardian's blocks only those count that are for a child of somebody.
    for (const who of [town.kid, town.family.kim, town.family.grown, town.nick]) {
      const own = made(world, 'guilds', 'owner_id', who.id).at(-1)!;
      world.add('child_blocked_guilds', { child_id: who.id, guild_id: own });
      world.member(own, world.person(`bot of ${who.name}`, { is_bot: true, bot_owner_id: who.id }));
    }
    // Both would lose sight of where they sit.
    world.tables.get('voice_states')!.find((one) => one.user_id === town.olga.id)!.channel_id = town.channels.clubVoice;
    const hidden = world.channel(town.garden, 'guild_stage', 'Club stage', { parent_id: town.area });
    world.sits(town.olga, hidden, { is_speaker: true });
    world.sits(town.nora, hidden);
  },
  async tell({ get, post, meanwhile, town, world }) {
    const { garden, meadow, lost, olga, adam, mona, nick, nora, pete, timo, dan, bob, ban, lena, family } = town;
    for (const who of everyone(town)) {
      if (who !== olga) await post(who, `/guilds/${garden}/transfer`, { newOwnerId: who === nick ? nora.id : nick.id });
      const own = made(world, 'guilds', 'owner_id', who.id).findLast((id) => ![garden, meadow, lost].includes(id))!;
      for (const next of [family.gus, who, nora, nora]) await post(who, `/guilds/${own}/transfer`, { newOwnerId: next.id });
      await get(who, `/guilds/${own}`);
      await get(nora, `/guilds/${own}/members`);
    }
    for (const server of [lost, '7']) await post(olga, `/guilds/${server}/transfer`, { newOwnerId: nick.id });
    for (const id of ['7', '0', garden]) await post(olga, `/guilds/${garden}/transfer`, { newOwnerId: id });
    await post(mona, `/guilds/${garden}/transfer`, { newOwnerId: nick.id }, { shaken: true });
    let owner = olga;
    // Some of them can't pass it on again.
    for (const next of [adam, olga, mona, nick, olga, timo, olga, pete, olga, bob]) {
      await post(owner, `/guilds/${garden}/transfer`, { newOwnerId: next.id });
      for (const who of [owner, next]) await get(who, `/guilds/${garden}`);
      owner = next;
    }
    for (const next of [dan, ban, lena]) await post(mona, `/guilds/${meadow}/transfer`, { newOwnerId: next.id });
    await meanwhile(...ownerGoes('UPDATE OF owner_id ON guilds'), () => post(mona, `/guilds/${meadow}/transfer`, { newOwnerId: nick.id }));
    await post(mona, `/guilds/${meadow}/transfer`, { newOwnerId: nick.id });
    await get(nick, `/guilds/${meadow}/audit-log`);
  },
};

const leaving: Story = {
  name: 'servers: everyone leaves',
  more(world, town) {
    // What they had there goes with them, and nothing of the others'.
    for (const who of [town.nick, town.nora]) world.override(town.channels.general, 'member', who.id, 2n, 0n);
    world.sits(town.nick, town.channels.stage);
  },
  async tell({ get, post, livekitSays, town, world }) {
    const { garden, meadow, lost, olga, nick, kid } = town;
    for (const [n, who] of everyone(town).entries()) {
      livekitSays(n % 2 ? 'yes' : 'not_found');
      for (const server of [garden, garden, meadow, lost, '7']) await post(who, `/guilds/${server}/leave`, n % 3 ? undefined : {});
      await get(who, '/guilds');
      await get(who, `/guilds/${garden}/members`);
    }
    await post(kid, `/guilds/${garden}/leave`, undefined, { shaken: true });
    await get(olga, `/guilds/${garden}/members`);
    await get(olga, `/guilds/${garden}/audit-log`);
    await get(nick, '/users/@me/read-states');
    await get(town.mona, `/guilds/${made(world, 'guilds', 'id', meadow)[0]}/members`);
  },
};

const bringing: Story = {
  name: 'servers: everyone brings a bot',
  more(world, town) {
    for (const who of everyone(town)) world.person(`bot_${who.name}`, { is_bot: true, bot_owner_id: who.id });
    const banned = made(world, 'users', 'bot_owner_id', clerk(town, 'manage_guild').id)[0]!;
    world.add('bans', { guild_id: town.garden, user_id: banned, moderator_id: town.olga.id, created_at: world.at(0) });
  },
  async tell({ get, post, town, world }) {
    const { garden, meadow, lost, olga, adam, mona, nick, bob, bots } = town;
    for (const who of everyone(town)) {
      const own = made(world, 'users', 'bot_owner_id', who.id).at(-1)!;
      for (const server of [garden, meadow, lost]) await post(who, `/guilds/${server}/bots`, { botId: own });
    }
    for (const who of [olga, adam]) for (const botId of [...bots.map((bot) => bot.id), nick.id, '7', '0']) await post(who, `/guilds/${garden}/bots`, { botId });
    await post(mona, `/guilds/${meadow}/bots`, { botId: made(world, 'users', 'bot_owner_id', mona.id)[0]! }, { shaken: true });
    await post(olga, '/guilds/7/bots', { botId: bob.id });
    for (const server of [garden, meadow]) await get(mona, `/guilds/${server}/members`);
    await get(bob, '/guilds');
  },
};

export default [making, changing, letIn, deleting, handing, leaving, bringing] satisfies Story[];
