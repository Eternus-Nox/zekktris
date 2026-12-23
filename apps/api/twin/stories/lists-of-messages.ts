import type { Story } from '../twin';

const everyone: Story = {
  name: 'messages: everyone in every channel',
  async tell({ get, town }) {
    const people = Object.values(town).filter((one) => typeof one === 'object' && 'token' in one);
    for (const who of people) {
      for (const channel of [...Object.values(town.channels), ...Object.values(town.dms), town.thread, town.area]) {
        await get(who, `/channels/${channel}/messages`);
      }
    }
  },
};

const pages: Story = {
  name: 'messages: every page from every message',
  async tell({ get, town }) {
    const { nick, channels, dms, messages, thread } = town;
    const cursors = [...Object.values(messages), thread];
    for (const cursor of cursors) {
      for (const way of ['before', 'after', 'around']) {
        for (const limit of [1, 2, 5]) await get(nick, `/channels/${channels.general}/messages?${way}=${cursor}&limit=${limit}`);
      }
    }
    await get(nick, `/channels/${channels.general}/messages?after=${cursors[3]}&before=${cursors[9]}`);
    await get(nick, `/channels/${channels.general}/messages?after=${cursors[3]}&before=${cursors[9]}&around=${cursors[5]}`);
    for (const limit of [1, 3, 100]) await get(nick, `/channels/${dms.open}/messages?limit=${limit}`);
  },
};

const shaken: Story = {
  name: 'messages: with something wrong',
  async tell({ get, town }) {
    const { nick, channels, messages } = town;
    await get(nick, `/channels/${channels.general}/messages?limit=2&before=${messages.poll}`, { shaken: true });
    await get(nick, `/channels/${channels.general}/messages?limit=2&around=${messages.poll}`, { shaken: true });
    await get(nick, `/channels/${channels.general}/messages?after=${messages.poll}`, { shaken: true });
  },
};

export default [everyone, pages, shaken];
