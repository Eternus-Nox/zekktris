import { Permissions as P } from '@zekktris/shared/permissions';
import type { Story } from '../twin';

const LISTS = [
  '', '/members', '/roles', '/self-assignable-roles', '/emojis', '/stickers', '/commands', '/onboarding/stats', '/channels', '/invites', '/events', '/bans',
  '/audit-log', '/audit-log/export', '/automod-rules', '/reaction-roles', '/reports',
];

const looks: Story = {
  name: 'servers: everyone looks at what there is',
  async tell({ get, town }) {
    for (const who of town.everyone) {
      await get(who, '/guilds');
      for (const guild of [town.garden, town.meadow, town.lost, town.nick.id]) for (const list of LISTS) await get(who, `/guilds/${guild}${list}`);
    }
    for (const code of [...town.invites, 'nothing', 'x'.repeat(64), 'x'.repeat(65), 'my%20server', '%C3%A9', '%00', 'a%2Fb', 'a+b', '%', '%F0']) {
      await get(null, `/invites/${code}`);
      await get(town.nick, `/invites/${code}`);
    }
  },
};

const closely: Story = {
  name: 'servers: everyone looks closely',
  async tell({ get, town }) {
    const channels = [...Object.values(town.channels), town.area, town.thread, ...Object.values(town.threads), town.dms.open, town.nick.id];
    for (const who of town.everyone) {
      for (const channel of channels) for (const list of ['', '/permissions', '/webhooks']) await get(who, `/channels/${channel}${list}`);
      for (const event of [...Object.values(town.events), town.nick.id]) for (const list of ['', '/attendees']) await get(who, `/guilds/${town.garden}/events/${event}${list}`);
      await get(town.nick, `/guilds/${town.garden}/members/${who.id}`);
      await get(who, `/guilds/${town.garden}/members/${town.nora.id}`);
    }
  },
};

const pages: Story = {
  name: 'servers: page after page',
  async tell({ get, town }) {
    const { olga, nick, mona, garden, meadow, roles, events } = town;
    for (const query of ['limit=2', `after=${nick.id}`, `after=${nick.id}&limit=3`, 'limit=1000', 'limit=1001', 'after=0']) await get(nick, `/guilds/${garden}/members?${query}`);
    await get(nick, `/guilds/${meadow}/members`);
    const { json } = await get(olga, `/guilds/${garden}/audit-log?limit=2`);
    const last = (json as { entries: Array<{ id: string }> }).entries.at(-1)!.id;
    const prefixes = ['member', 'member.', 'role', '%25', 'member_', 'x', '%5C', ''].map((text) => `actionPrefix=${text}`);
    for (const query of [`before=${last}`, `before=${last}&limit=1`, `actorId=${olga.id}`, `actorId=${roles.mod}`, `actorId=${olga.id}&actionPrefix=member`, ...prefixes]) {
      await get(olga, `/guilds/${garden}/audit-log?${query}`);
    }
    const { json: some } = await get(olga, `/guilds/${garden}/reports?status=resolved&limit=2`);
    const report = (some as { reports: Array<{ id: string }> }).reports.at(-1)!.id;
    const kinds = ['open', 'resolved', 'dismissed', 'all'].flatMap((status) => [`status=${status}`, `status=${status}&targetType=user`, `status=${status}&targetType=message&limit=2`]);
    for (const query of [...kinds, 'targetType=user', `status=resolved&before=${report}`]) for (const who of [olga, mona]) await get(who, `/guilds/${garden}/reports?${query}`);
    for (const query of ['status=scheduled', 'status=active', 'status=completed', 'status=canceled&includeArchived=false', 'includeArchived=true', 'includeArchived=false', 'limit=1', 'limit=2&includeArchived=true']) {
      for (const who of [olga, nick]) await get(who, `/guilds/${garden}/events?${query}`);
    }
    for (const query of ['status=going', 'status=maybe', 'status=declined', 'limit=1', 'limit=200']) await get(nick, `/guilds/${garden}/events/${events.walk}/attendees?${query}`);
  },
};

const discovery: Story = {
  name: 'servers: to join',
  async tell({ get, town }) {
    const texts = ['', '%20', 'meadow', 'MEADOW', 'flower', '100%25', '_', 'come_in', '%5C', 'pond', 'nothing', '%20pond%20', '%C3%A9', 'x'.repeat(200), 'x'.repeat(201)].map((q) => `q=${q}`);
    const categories = ['Music', 'music', '%20Music%20', 'Other', 'Gaming', 'Nothing', ''].map((category) => `category=${category}`);
    for (const query of ['', ...texts, ...categories, 'q=meadow&category=Music', 'q=pond&category=Other', 'offset=1', 'offset=24', 'offset=100000', 'offset=9007199254740991']) {
      await get(town.nick, `/discovery?${query}`);
    }
    // More than a minute allows.
    for (let n = 0; n < 125; n++) await get(town.pete, '/discovery?offset=100000');
  },
};

const shaken: Story = {
  name: 'servers: with something wrong',
  async tell({ get, town }) {
    const { olga, garden, meadow, channels, events, nora } = town;
    const queries: Record<string, string> = {
      '/members': `?limit=2&after=${nora.id}`,
      '/audit-log': `?before=${nora.id}&limit=2&actionPrefix=member&actorId=${olga.id}`,
      '/reports': `?status=open&targetType=user&before=${nora.id}&limit=2`,
      '/events': '?status=active&includeArchived=true&limit=2',
    };
    for (const list of LISTS) await get(olga, `/guilds/${garden}${list}${queries[list] ?? ''}`, { shaken: true });
    await get(olga, `/guilds/${garden}/audit-log?actionPrefix=${'%F0%9F%8C%B7'.repeat(50)}`);
    await get(olga, `/guilds/${garden}/audit-log?actionPrefix=${'%F0%9F%8C%B7'.repeat(51)}`);
    await get(olga, '/guilds', { shaken: true });
    await get(olga, `/guilds/${garden}/members/${nora.id}`, { shaken: true });
    await get(olga, `/guilds/${garden}/events/${events.walk}`, { shaken: true });
    await get(olga, `/guilds/${garden}/events/${events.walk}/attendees?status=going&limit=2`, { shaken: true });
    await get(olga, `/guilds/${meadow}`, { shaken: true });
    for (const list of ['', '/permissions', '/webhooks']) await get(olga, `/channels/${channels.general}${list}`, { shaken: true });
    await get(olga, `/invites/${town.invites[0]}`, { shaken: true });
  },
};

/** The list names every right of an administrator, though only one bit is set. */
const inOne: Story = {
  name: 'servers: administrators of one channel or category',
  more(world, { channels, area, nick, nora }) {
    world.override(channels.general, 'member', nick.id, P.ADMINISTRATOR, 0n);
    world.override(area, 'member', nora.id, P.ADMINISTRATOR, 0n);
  },
  async tell({ get, town }) {
    for (const who of [town.nick, town.nora, town.olga]) await get(who, `/guilds/${town.garden}/channels`);
  },
};

/** Alone, for the many requests that nobody may make in a minute. */
const discoveryShaken: Story = {
  name: 'servers: to join, with something wrong',
  async tell({ get, town }) {
    await get(town.nick, '/discovery?q=meadow&category=Music', { shaken: true });
    await get(town.nora, '/discovery?offset=1', { shaken: true });
  },
};

export default [looks, closely, pages, discovery, shaken, inOne, discoveryShaken];
