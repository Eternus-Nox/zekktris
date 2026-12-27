import { Permissions as P } from '@zekktris/shared/permissions';
import type { Json } from '../json';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';
import { clerk, everyone, someone } from './small-changes-of-servers';

const MINUTE = 60_000;
const everybody = (town: Town) => [...everyone(town), ...Object.values(town.family)];
const row = (world: World, table: string, id: string) => world.tables.get(table)!.find((one) => one.id === id)!;
/** Servers of stan, by name, that each ask something else of whoever comes. */
export const servers = (world: World) => Object.fromEntries(world.tables.get('guilds')!.filter((one) => String(one.name).startsWith('The ')).map((one) => [String(one.name).slice(4), String(one.id)]));
export const codeOf = (world: World, name: string) => `${name}-${world.number}`;

export function open(world: World, town: Town): void {
  const { stan, kid, bea, family } = town;
  const server = (name: string, more = {}, channels: Array<[string, string, Row?]> = [['guild_text', 'general']]) => {
    const id = world.guild(`The ${name}`, stan, { discoverable: true, ...more });
    const made = channels.map(([kind, called, how]) => world.channel(id, kind, called, how));
    world.add('invites', { code: codeOf(world, name), guild_id: id, channel_id: made[0] ?? id, inviter_id: stan.id, created_at: world.at(-MINUTE) });
    return { id, made };
  };
  server('mailed', { require_verified_email: true });
  server('old', { min_account_age_minutes: 90 });
  server('closed', { raid_mode_enabled: true });
  server('strict', { rules_content: 'Be kind', rules_updated_at: world.at(-MINUTE) });
  // Of the three it needs only half.
  server('half', { join_rate_limit_count: 1, join_rate_limit_seconds: null });
  const quiet = server('quiet', { welcome_message_enabled: true }, []);
  // Greeted in the first of the channels, by the place it has. Somebody was here before.
  const warm = server('warm', { welcome_message_enabled: true, welcome_message_template: 'Hi {user}, {user}! {USER} $&' }, [['guild_text', 'second', { position: 2 }], ['guild_voice', 'Talk', { position: 0 }], ['guild_text', 'first', { position: 1 }]]);
  for (const channel of warm.made) world.message(channel, stan, 'old news');
  Object.assign(row(world, 'guilds', warm.id), { welcome_channel_id: world.channel(warm.id, 'guild_text', 'gone', { deleted_at: world.at(-MINUTE) }), system_channel_id: warm.made[1] });
  world.add('read_states', { user_id: town.nick.id, channel_id: warm.made[0], last_message_id: null, mention_count: 3, updated_at: world.at(-MINUTE) });
  const hall = server('hall', { welcome_message_enabled: true, welcome_message_template: '' }, [['guild_text', 'general'], ['guild_text', 'hall', { position: 5 }]]);
  Object.assign(row(world, 'guilds', hall.id), { welcome_channel_id: null, system_channel_id: hall.made[1] });
  const gate = server('gate', { welcome_message_enabled: true }, [['guild_text', 'general'], ['guild_text', 'system', { position: 4 }], ['guild_text', 'gate', { position: 5 }]]);
  Object.assign(row(world, 'guilds', gate.id), { welcome_channel_id: gate.made[2], system_channel_id: gate.made[1] });
  // Not a place where one can be greeted, so in the next one.
  const porch = server('porch', { welcome_message_enabled: true }, [['guild_text', 'general'], ['guild_text', 'porch', { position: 5 }]]);
  Object.assign(row(world, 'guilds', porch.id), { welcome_channel_id: hall.made[1], system_channel_id: porch.made[1] });
  for (const child of [kid, family.kim, family.toby, family.alone, bea]) for (const id of [warm.id, quiet.id]) world.add('child_blocked_guilds', { child_id: child.id, guild_id: id });
  row(world, 'users', town.nora.id).email_verified = false;
  row(world, 'users', town.otto.id).created_at = world.at(-200 * MINUTE);
  row(world, 'users', town.hush.id).created_at = world.at(-90 * MINUTE);
}

/** What someone finds who has just come in. */
async function lookRound({ get, world }: Twin, who: Person): Promise<void> {
  await get(who, '/guilds');
  for (const name of ['strict', 'warm']) for (const what of ['', '/channels', '/members']) await get(who, `/guilds/${servers(world)[name]}${what}`);
  await get(who, '/users/@me/read-states');
}

const byInvite: Story = {
  name: 'joining: everyone by every invite',
  more: open,
  async tell(twin) {
    const { get, post, again, town, world } = twin;
    const { garden, invites, olga, stan, nick } = town;
    const codes = [...invites, ...Object.keys(servers(world)).map((name) => codeOf(world, name))];
    // Used up, too late, and good for one more: by those who aren't in yet.
    const [, few, none, late] = invites as [string, string, string, string];
    for (const who of [town.otto, town.bea]) for (const code of [none, late, few]) await post(who, `/invites/${code}`);
    for (const who of everybody(town)) {
      for (const code of codes) await post(who, `/invites/${code}`);
      if ([nick, town.bea, town.family.kim].includes(who)) await lookRound(twin, who);
    }
    again('guild-join');
    for (const code of ['x', 'x'.repeat(64), 'x'.repeat(65), '%20', '%00', '%C3%A9', '%22', invites[0]!.toUpperCase()]) await post(nick, `/invites/${code}`);
    for (const code of codes.slice(0, 2)) await post(town.bea, `/invites/${code}`, { any: 'thing' }, { shaken: true });
    await get(olga, `/guilds/${garden}/invites`);
    for (const server of Object.values(servers(world))) for (const what of ['/invites', '/audit-log', '/members']) await get(stan, `/guilds/${server}${what}`);
  },
};

const byList: Story = {
  name: 'joining: everyone into every public server',
  more: open,
  async tell(twin) {
    const { get, post, again, town, world } = twin;
    const { garden, meadow, lost, stan, mona, nick } = town;
    const all = [garden, meadow, lost, ...Object.values(servers(world))];
    for (const who of everybody(town)) {
      for (const server of all) await post(who, `/guilds/${server}/discovery/join`);
      await post(who, `/guilds/${servers(world).warm}/discovery/join`);
      if ([nick, town.otto, town.family.gina].includes(who)) await lookRound(twin, who);
    }
    again('guild-join');
    await post(nick, '/guilds/7/discovery/join');
    await post(town.bea, `/guilds/${servers(world).hall}/discovery/join`, { any: 'thing' }, { shaken: true });
    for (const server of Object.values(servers(world))) await get(stan, `/guilds/${server}/audit-log`);
    await get(mona, `/guilds/${meadow}/members`);
  },
};

const tooMany: Story = {
  name: 'joining: a server closes when too many come',
  more(world, town) {
    for (const name of ['Busy', 'Busier']) {
      const id = world.guild(name, town.stan, { discoverable: true, join_rate_limit_count: 3, join_rate_limit_seconds: 600, updated_at: world.at(-MINUTE) });
      world.add('invites', { code: codeOf(world, name), guild_id: id, channel_id: world.channel(id, 'guild_text', 'general'), max_uses: 9, created_at: world.at(-MINUTE) });
      // One was here before, and one has just come.
      world.member(id, town.pam, [], { joined_at: world.at(-601_000) });
      world.member(id, town.pete, [], { joined_at: world.at(-5000) });
    }
  },
  async tell({ get, post, patch, town, world }) {
    const { stan, pete, nick, nora, bea, otto, adam, timo } = town;
    const guild = (name: string) => String(world.tables.get('guilds')!.find((one) => one.name === name)!.id);
    const ways: Array<[string, string]> = [[guild('Busy'), `/invites/${codeOf(world, 'Busy')}`], [guild('Busier'), `/guilds/${guild('Busier')}/discovery/join`]];
    for (const [server, way] of ways) {
      for (const who of [nick, nora, bea, otto, adam]) await post(who, way);
      // Those who are in don't come in again, and it opens when somebody opens it.
      for (const who of [pete, nick]) await post(who, way);
      await get(stan, `/guilds/${server}/audit-log`);
      await get(stan, `/guilds/${server}/invites`);
      await patch(stan, `/guilds/${server}`, { raidModeEnabled: false });
      await post(timo, way);
      await patch(stan, `/guilds/${server}`, { raidModeEnabled: false, joinRateLimitCount: 0 });
      for (const who of [timo, bea]) await post(who, way);
      await get(stan, `/guilds/${server}`);
    }
  },
};

const often: Story = {
  name: 'joining: in and out all the time',
  async tell({ post, town }) {
    const { garden, lena, bea, invites } = town;
    for (let n = 0; n < 16; n++) {
      await post(bea, `/invites/${invites[0]}`);
      if (n < 15) await post(bea, `/guilds/${garden}/discovery/join`);
      await post(bea, `/guilds/${garden}/leave`);
    }
    await post(lena, `/invites/${invites[0]}`);
  },
};

const handling: Story = {
  name: 'reports: everyone handles some',
  more(world, town) {
    const { garden, meadow, channels, nick, nora, olga, adam, mona } = town;
    const { general, club, fresh, gone } = channels;
    // May delete what others write, where they get to see it.
    world.member(garden, world.person('cleaner'), [world.role(garden, 'Cleaner', P.MANAGE_MESSAGES, 1)]);
    const report = (about: object) => world.add('reports', { id: world.id(), guild_id: garden, reporter_id: nick.id, target_type: 'message', target_user_id: nora.id, reason: 'spam', details: '/by', created_at: world.at(-MINUTE), ...about });
    for (const who of everyone(town)) {
      const troll = world.person(`troll_of_${who.name}`);
      world.member(garden, troll);
      const said = (channel: string, more = {}) => ({ message_id: world.message(channel, troll, 'buy this', more), channel_id: channel, target_user_id: troll.id, message_content: 'buy this' });
      report({ ...said(general), reason: who.name });
      report({ ...said(general), reason: who.name, status: 'resolved' });
      report({ ...said(club), reason: who.name });
      report({ ...said(general, { deleted_at: world.at(-MINUTE) }), reason: who.name });
      report({ target_type: 'user', target_user_id: troll.id, reason: who.name });
    }
    for (const [reason, about] of Object.entries({
      ofPurged: { message_id: world.id(), channel_id: general, message_content: 'long gone' },
      ofPurgedClub: { message_id: world.id(), channel_id: club, message_content: 'long gone' },
      ofNowhere: { message_id: world.id(), channel_id: null },
      noMessage: { message_id: null, channel_id: general },
      noUser: { target_type: 'user', target_user_id: null },
      ofOwner: { target_type: 'user', target_user_id: olga.id },
      ofAdmin: { target_type: 'user', target_user_id: adam.id },
      ofMod: { target_type: 'user', target_user_id: mona.id },
      ofStranger: { target_type: 'user', target_user_id: town.otto.id },
      ofLost: { message_id: world.message(gone, nora, 'lost'), channel_id: gone },
      ofFresh: { message_id: world.message(fresh, nora, 'the past'), channel_id: fresh, message_content: 'the past' },
      // As no report can be: it is somewhere else than where it says.
      ofMoved: { message_id: world.message(club, nora, 'not here'), channel_id: general, message_content: 'not here' },
      ofThread: { message_id: world.message(town.threads.ofClub, nora, 'in a thread'), channel_id: club, message_content: 'in a thread' },
      elsewhere: { guild_id: meadow, target_type: 'user', target_user_id: nick.id },
    })) report({ ...about, reason: `one ${reason}` });
  },
  async tell({ get, patch, town, world }) {
    const { garden, meadow, olga, adam, mona, stan } = town;
    const reports = world.tables.get('reports')!;
    const of = (reason: string) => reports.filter((one) => one.reason === reason).map((one) => `/guilds/${one.guild_id}/reports/${one.id}`);
    for (const who of everyone(town)) {
      const [inGeneral, before, inClub, removed, ofPerson] = of(who.name) as [string, string, string, string, string];
      await patch(who, before, { action: 'dismiss', note: 'It is fine', moderation: 'ban' });
      await patch(who, inGeneral, { action: 'resolve', moderation: 'delete_message' });
      await patch(who, inClub, { action: 'resolve', moderation: 'delete_message', note: 'Not here' });
      await patch(who, removed, { action: 'resolve', moderation: 'delete_message', note: '' });
      await patch(who, ofPerson, { action: 'resolve', moderation: 'ban', note: 'Out' });
      await patch(who, inGeneral, { action: 'resolve', moderation: 'ban' });
      await patch(who, ofPerson, { action: 'resolve' });
    }
    for (const one of reports.filter((r) => String(r.reason).startsWith('one ')).map((r) => String(r.reason))) {
      for (const who of [someone(world, 'cleaner'), mona, adam, olga, clerk(town, 'ban_members')]) for (const moderation of ['ban', 'delete_message', 'none']) await patch(who, of(one)[0]!, { action: 'resolve', moderation });
    }
    const [mine] = of('olga') as [string];
    for (const body of [{}, { action: 'resolve' }, { action: 'Resolve' }, { action: 'dismiss', note: null }, { action: 'dismiss', note: 'x'.repeat(1000) }, { action: 'dismiss', note: 'x'.repeat(1001) }, { action: 'resolve', moderation: 'kick' }, { action: 'dismiss', note: ' é\u202e\n' }]) await patch(olga, mine, body as Json);
    await patch(olga, mine, { action: 'dismiss', note: 'Shaken', moderation: 'none' }, { shaken: true });
    for (const path of [`/guilds/${garden}/reports/7`, `/guilds/7/reports/7`, mine.replace(garden, meadow)]) await patch(olga, path, { action: 'resolve' });
    for (const who of [olga, stan]) for (const what of ['reports?status=all&limit=100', 'audit-log?limit=100', 'bans']) await get(who, `/guilds/${garden}/${what}`);
  },
};

export default [byInvite, byList, tooMany, often, handling] satisfies Story[];
