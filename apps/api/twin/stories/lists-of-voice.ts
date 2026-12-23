import type { Story } from '../twin';

const everyone: Story = {
  name: 'voice: everyone asks who is where',
  async tell({ get, town }) {
    const people = Object.values(town).filter((one) => typeof one === 'object' && 'token' in one);
    for (const who of people) {
      await get(who, `/guilds/${town.garden}/voice/states`);
      for (const channel of [...Object.values(town.channels), ...Object.values(town.dms), town.thread, town.area]) {
        await get(who, `/channels/${channel}/voice/states`);
        await get(who, `/channels/${channel}/stage`);
      }
    }
  },
};

const shaken: Story = {
  name: 'voice: with something wrong',
  async tell({ get, town }) {
    await get(town.nick, `/guilds/${town.garden}/voice/states`, { shaken: true });
    await get(town.nick, `/channels/${town.channels.voice}/voice/states`, { shaken: true });
    await get(town.nick, `/channels/${town.channels.stage}/stage`, { shaken: true });
  },
};

export default [everyone, shaken];
