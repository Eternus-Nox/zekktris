import type { Story } from '../twin';

const everyone: Story = {
  name: 'messages: everyone in every channel',
  async tell({ get, town }) {
    for (const who of town.everyone) {
      for (const channel of [...Object.values(town.channels), ...Object.values(town.dms), town.thread, ...Object.values(town.threads), town.area]) {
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
    await get(nick, `/channels/${channels.general}/messages?after=${cursors[3]}&around=${cursors[5]}`);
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

const tokens: Story = {
  name: 'messages: with a token that is not good',
  async tell({ get, town, world }) {
    const { nick, channels } = town;
    for (const [name, claims] of Object.entries({
      'an old token': { iat: 1, exp: 2 },
      'one of another day': { exp: undefined },
      'another issuer': { iss: 'zekk' },
      'another audience': { aud: 'zekktris' },
      'no session': { sid: undefined },
      'no such session': { sid: '0' },
      'a name for a session': { sid: 'x' },
      nobody: { sub: undefined },
      'a name for somebody': { sub: 'nick' },
      'a number for somebody': { sub: 5 },
      'one that begins later': { nbf: Math.floor(Date.now() / 1000) + 600 },
    })) {
      await get({ ...nick, name, token: `Bearer ${world.token(nick.id, nick.session, claims)}` }, `/channels/${channels.general}/messages?limit=1`);
    }
  },
};

const around: Story = {
  name: 'messages: everyone looks around in every channel',
  async tell({ get, town }) {
    const { nora, channels, dms, thread, threads, area, garden, meadow, lost } = town;
    for (const who of town.everyone) {
      for (const channel of [...Object.values(channels), ...Object.values(dms), thread, ...Object.values(threads), area, who.id]) {
        for (const list of ['pins', 'attachments', 'threads', 'messages/search?q=hello', 'messages/search']) await get(who, `/channels/${channel}/${list}`);
      }
      for (const guild of [garden, meadow, lost, who.id]) await get(who, `/guilds/${guild}/messages/search?q=number+OR+hello+OR+in`);
      for (const list of ['mentions', 'read-states', 'saved', 'scheduled-messages', 'dms/search?q=hello', `dms/search?author_id=${nora.id}`]) await get(who, `/users/@me/${list}`);
    }
  },
};

const single: Story = {
  name: 'messages: one by one',
  async tell({ get, town }) {
    const { olga, nick, nora, kid, ban, channels, dms, messages, forwards, secret } = town;
    const all = [...Object.values(messages), ...Object.values(forwards), secret, nick.id];
    for (const who of [olga, nick, nora, kid, ban, null]) {
      for (const message of all) {
        for (const channel of [channels.general, channels.club]) await get(who, `/channels/${channel}/messages/${message}`);
        for (const emoji of ['👍', '🌷', 'z', '%F0']) await get(who, `/channels/${channels.general}/messages/${message}/reactions/${emoji.startsWith('%') ? emoji : encodeURIComponent(emoji)}`);
      }
      for (const dm of Object.values(dms)) {
        const { json } = await get(who, `/channels/${dm}/messages?limit=100`);
        for (const { id } of (json as { messages?: Array<{ id: string }> }).messages ?? []) for (const one of [nick, nora]) await get(one, `/channels/${dm}/messages/${id}`);
      }
    }
    const { json: past } = await get(olga, `/channels/${channels.fresh}/messages?limit=1`);
    const old = `/channels/${channels.fresh}/messages/${(past as { messages: Array<{ id: string }> }).messages[0]!.id}`;
    for (const who of [olga, nick, nora]) for (const path of [old, `${old}/reactions/z`]) await get(who, path);
    await get(nick, `/channels/${channels.general}/messages/${messages.poll}/reactions/${encodeURIComponent('🎉')}`);
    const liked = `/channels/${channels.general}/messages/${messages.liked}/reactions`;
    for (const emoji of ['é', '👍👍', 'x'.repeat(64), 'x'.repeat(65), `é${'x'.repeat(62)}`, `é${'x'.repeat(63)}`, 'é'.repeat(40), '%', 'a/b', '.', '..', '%2e%2e', ' ', '+', '\u0000', ':wave:12', 'a?b', 'a;b', '1.5']) {
      await get(nick, `${liked}/${encodeURIComponent(emoji)}`);
      await get(nick, `${liked}/${encodeURIComponent(encodeURIComponent(emoji))}`);
      await get(nick, `${liked}/${encodeURI(emoji)}`);
    }
    for (const query of ['limit=1', 'limit=2', `after=${olga.id}`, `after=${nick.id}&limit=2`, 'after=9223372036854775807']) await get(nick, `${liked}/%F0%9F%91%8D?${query}`);
  },
};

const looking: Story = {
  name: 'messages: looking for words',
  async tell({ get, town }) {
    const { nick, nora, garden, channels, dms, messages, thread } = town;
    const words = ['hello', 'HELLO', 'rose', 'plants', 'numbers', '"number 5"', '"for number"', 'number -5', '-number', '-'.repeat(60), 'hello OR vote', 'the', ' ', '', "o'clock", '"', 'a & | ! ( : *', 'é', '🌷', '<b>', 'x'.repeat(200), 'x'.repeat(201), ' hello ', '\u00a0', 'soon'];
    for (const q of words.map(encodeURIComponent)) {
      for (const who of [nick, nora]) {
        for (const path of [`/channels/${channels.general}/messages`, `/channels/${channels.busy}/messages`, `/channels/${dms.shy}/messages`, `/guilds/${garden}/messages`, '/users/@me/dms']) await get(who, `${path}/search?q=${q}`);
      }
    }
    for (const place of [`/channels/${channels.general}/messages/search`, '/users/@me/dms/search']) {
      for (const query of [`author_id=${nick.id}`, `author_id=${nora.id}&limit=2`, `before=${messages.poll}`, `after=${messages.poll}`, `after=${messages.hello}&before=${messages.poll}`, `q=hello&author_id=${nora.id}`, `q=%20&after=${messages.poll}`, 'q=hello&limit=1']) {
        await get(nick, `${place}?${query}`);
      }
    }
    for (const query of ['', '&limit=1', '&limit=50', '&limit=51', `&channelId=${channels.busy}`, `&channelId=${channels.club}`, `&channelId=${channels.fresh}`, `&channelId=${thread}`, `&channelId=${dms.open}`, `&authorId=${nora.id}`, `&before=${messages.poll}`, `&after=${messages.poll}`]) {
      await get(nick, `/guilds/${garden}/messages/search?q=number+OR+hello+OR+in${query}`);
    }
  },
};

const kept: Story = {
  name: 'messages: page after page of what was kept',
  async tell({ get, town }) {
    const { nick, nora, otto, bea, channels, messages, secret, dms } = town;
    for (const limit of [1, 3, 7, 100]) {
      for (const who of [nick, nora, otto]) {
        for (let cursor: string | null = ''; cursor !== null; ) {
          const { json } = await get(who, `/users/@me/saved?limit=${limit}${cursor && `&cursor=${cursor}`}`);
          cursor = (json as { nextCursor: string | null }).nextCursor;
        }
      }
    }
    for (const limit of [0, 101]) await get(nick, `/users/@me/saved?limit=${limit}`);
    const { json } = await get(nick, '/users/@me/saved?limit=2');
    const [at, id] = (json as { nextCursor: string }).nextCursor.split('_') as [string, string];
    for (const cursor of [at, `${at}_`, `${at}_0`, `${at}_${id}_1`, `${at}_x`, `${at}_-1`, `_${id}`, at.slice(0, 10), '2026', '1', '2026-02-30T00:00:00.000Z', '2026-13-01T00:00:00.000Z', `${at}_${'0'.repeat(80)}`, 'x'.repeat(81), '0000-01-01T00:00:00.000Z', '0001-01-01T00:00:00.000Z', '-000001-01-01T00:00:00.000Z', '+010000-01-01T00:00:00.000Z']) {
      await get(nick, `/users/@me/saved?cursor=${encodeURIComponent(cursor)}`);
    }
    const ids = [...Object.values(messages), secret, nick.id];
    for (const list of [ids, ids.toReversed(), [], ['x'], [` ${ids[0]} `, '', '-1', '1'.repeat(30), ids[1]!], ['1'.repeat(2000)], ['1'.repeat(2001)]]) {
      for (const who of [nick, nora]) await get(who, `/users/@me/saved/members?ids=${encodeURIComponent(list.join(','))}`);
    }
    for (const query of [`before=${messages.poll}`, `before=${messages.poll}&limit=1`, `before=${messages.mentions}`, 'limit=1', 'limit=3', 'limit=50', 'limit=51']) await get(nick, `/users/@me/mentions?${query}`);
    for (const limit of [1, 2]) await get(bea, `/users/@me/mentions?limit=${limit}`);
    for (const channel of [channels.general, channels.busy, dms.open]) {
      const { json: files } = await get(nick, `/channels/${channel}/attachments?limit=3`);
      const last = (files as { attachments: Array<{ id: string }> }).attachments.at(-1)?.id ?? id;
      for (const query of [`before=${last}`, `before=${last}&limit=1`, 'kind=media', 'kind=files', `kind=media&limit=2&before=${last}`, 'kind=x', 'limit=100']) await get(nick, `/channels/${channel}/attachments?${query}`);
    }
  },
};

const aroundShaken: Story = {
  name: 'messages: looking around with something wrong',
  async tell({ get, town }) {
    const { nick, nora, garden, channels, messages } = town;
    const general = `/channels/${channels.general}`;
    for (const path of [
      `${general}/pins`, `${general}/threads`, `${general}/attachments?before=${messages.poll}&limit=2&kind=media`, `${general}/messages/${messages.liked}`,
      `${general}/messages/${messages.liked}/reactions/%F0%9F%91%8D?limit=2&after=${nick.id}`, `${general}/messages/search?q=hello&limit=2&author_id=${nora.id}&before=${messages.poll}&after=${messages.hello}`,
      `/guilds/${garden}/messages/search?q=hello&channelId=${channels.general}&authorId=${nora.id}&before=${messages.poll}&after=${messages.hello}&limit=2`,
      `/users/@me/dms/search?q=hello&limit=2&author_id=${nora.id}`, `/users/@me/mentions?before=${messages.poll}&limit=2`, '/users/@me/read-states', '/users/@me/saved?cursor=x&limit=2',
      `/users/@me/saved/members?ids=${messages.poll}`, '/users/@me/scheduled-messages',
    ]) {
      await get(nick, path, { shaken: true });
    }
  },
};

export default [everyone, pages, shaken, tokens, around, single, looking, kept, aroundShaken];
