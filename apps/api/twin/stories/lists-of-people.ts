import type { Story } from '../twin';

const everyone: Story = {
  name: 'people: everyone looks at themselves and at the others',
  async tell({ get, town }) {
    const all = [...town.everyone, ...Object.values(town.family)];
    for (const who of all) {
      for (const list of ['', '/voice-prefs', '/notification-settings', '/relationships', '/dm-nicknames', '/channels', '/events', '/bots']) await get(who, `/users/@me${list}`);
      await get(who, '/family/me');
      for (const other of all) await get(who, `/users/${other.id}`);
    }
  },
};

const closely: Story = {
  name: 'people: everyone looks closely',
  async tell({ get, town }) {
    for (const who of [...town.everyone, ...Object.values(town.family)]) {
      for (const dm of [...Object.values(town.dms), town.channels.general]) await get(who, `/users/@me/channels/${dm}/settings`);
      for (const bot of [...town.bots, town.nick]) await get(who, `/users/@me/bots/${bot.id}/commands`);
    }
  },
};

const instance: Story = {
  name: 'people: what the server says of itself',
  more(world) {
    for (const [key, value] of [
      ['monetize.stream.p1080', 'legend'], ['monetize.stream.k2', 'none'], ['monetize.stream.k4', 'gold'], ['monetize.stream.fps60', 'guardian'], ['monetize.camera.p1080', 'scout'],
      ['monetize.camera.k4', null], ['monetize.camera.fps60', 'legend'], ['upload.cap_mb.free', '25'], ['upload.cap_mb.scout', '0'], ['upload.cap_mb.guardian', ' 1e3 '], ['upload.cap_mb.legend', '2.5'],
    ] as const) {
      world.add('instance_settings', { key, value });
    }
  },
  async tell({ get, town }) {
    for (const who of [null, town.nick, town.bob]) for (const what of ['info', 'monetization']) await get(who, `/instance/${what}`);
  },
};

const shaken: Story = {
  name: 'people: with something wrong',
  async tell({ get, town }) {
    const { olga, nick, nora, dms, bots } = town;
    for (const list of ['', '/voice-prefs', '/notification-settings', '/relationships', '/dm-nicknames', '/channels', '/events', '/bots']) await get(nick, `/users/@me${list}`, { shaken: true });
    await get(nick, '/family/me', { shaken: true });
    await get(nick, `/users/${nora.id}`, { shaken: true });
    await get(nick, `/users/@me/channels/${dms.open}/settings`, { shaken: true });
    await get(olga, `/users/@me/bots/${bots[0]!.id}/commands`, { shaken: true });
    for (const what of ['info', 'monetization']) await get(nick, `/instance/${what}`, { shaken: true });
  },
};

export default [everyone, closely, instance, shaken];
