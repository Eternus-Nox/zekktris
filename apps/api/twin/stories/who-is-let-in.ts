/** Who may use which route: a person, a bot, Siri, or nobody (src/auth/middleware.ts). */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { form, type Part } from '../form';
import type { Json } from '../json';
import type { Options, Story } from '../twin';
import { inside } from './conversations';
import { haveCalled } from './voice';
import type { Person, Town, World } from '../world';

const CRATES = join(import.meta.dirname, '../../../../rust/crates');

/** Each route that Rust answers. Who may ask there, as its list says, is what is to be shown. */
const ROUTES = readdirSync(CRATES, { recursive: true, encoding: 'utf8' })
  .filter((file) => /\/src\/areas.*\.rs$/.test(file))
  .sort()
  .flatMap((file) => [...readFileSync(join(CRATES, file), 'utf8').matchAll(/(?:^ +|routes!\[)(GET|POST|PATCH|PUT|DELETE) "(\/[^"]+)" => /gm)])
  .map(([, method, path]) => ({ method: method!, path: path!.replaceAll(/[:*]\w+/g, '7') }));

const FILE: Part = { name: 'files[0]', file: 'a.txt', is: 'a file' };
const withFile = (says: Json = {}): Options => form({ name: 'payload_json', is: JSON.stringify(says) }, FILE);

/** What nobody is let in with, whatever it is for. */
function strangers(world: World, { nick, lena, bots, ban }: Town): Array<Person | null> {
  const says = (name: string, token: string): Person => ({ ...nick, name, token });
  const banned = world.person('away', { banned_at: world.at(-60_000) });
  const over = { ...nick, session: world.id() };
  world.add('sessions', { id: over.session, user_id: nick.id, refresh_token_hash: 'over', expires_at: world.at(-1000) });
  const plain = nick.token.replace('Bearer ', '');
  return [
    null,
    ...['', 'Bearer', 'Bearer ', 'bearer x', 'Bearer x', 'Bot', 'Bot ', 'Bot x', 'Bot zkbot_x', 'bot zkbot_x', 'Intent ', 'Intent x', 'Basic eDp5', 'x', `Intent ${plain}`, `Bot ${plain}`, `${nick.token}, ${nick.token}`, 'Bearer é']
      .map((token, n) => says(`somebody with token ${n}`, token)),
    says('a bot without "Bot"', bots[0]!.token.replace('Bot', 'Bearer')),
    lena, world.siri(lena), world.siri(ban), world.siri(banned), world.siri(over), world.siri({ ...nick, session: lena.session }), world.siri({ ...nick, session: '7' }),
    says('Siri in an app', world.siri(nick).token.replace('Intent', 'Bearer')),
    ...[{ exp: 1 }, { sid: 'x' }, { sub: 'x' }, { sid: undefined }, { aud: 'zekktris' }, { aud: ['zekktris-web'] }, { iss: 'x' }].map((more) => world.siri(nick, more)),
    // Of these some are all right: whoever was banned for a while, or their bots.
    ...bots,
  ];
}

const everywhere: Story = {
  name: 'who is let in: everywhere',
  async tell(twin) {
    const { world, town: { nick, bob } } = twin;
    const siri = world.siri(nick);
    const old = world.siri(nick, { upl: undefined });
    for (const { method, path } of ROUTES) {
      const body = method === 'GET' ? undefined : {};
      for (const who of [null, bob, siri, old]) await twin.call(who, method, path, body);
      if (method !== 'GET') for (const who of [siri, old]) await twin.call(who, method, path, undefined, withFile());
    }
  },
};

const unknown = new WeakMap<World, Array<Person | null>>();

const nowhere: Story = {
  name: 'who is let in: nobody',
  more: (world, town) => void unknown.set(world, strangers(world, town)),
  async tell({ get, post, world, town: { channels, dms } }) {
    for (const who of unknown.get(world)!) {
      await get(who, '/users/@me/channels');
      await get(who, '/guilds');
      await get(who, '/admin/stats');
      await get(who, '/users/@me/sessions');
      await post(who, `/channels/${channels.general}/messages`, { content: 'hi' });
      await post(who, `/channels/${dms.open}/poke`);
      await post(who, '/auth/verify-email', { token: 'x' });
    }
  },
};

/** The watch, the widgets, Siri and the share sheet: they list the conversations, send into them, and poke. */
const siri: Story = {
  name: 'who is let in: Siri and the share sheet',
  async tell(twin) {
    const { get, post, again, change, world, town } = twin;
    const { nick, channels, threads, messages, sticker } = town;
    const poll = { question: 'Which?', options: ['a', 'b'], durationHours: 1 };
    for (const [n, [dm, [who]]] of inside(town).entries()) {
      const hers = world.siri(who!);
      const to = `/channels/${dm}/messages`;
      again('dm-send', 'poke');
      await get(hers, '/users/@me/channels');
      await post(hers, to, { content: 'said to Siri', nonce: `siri-${n}` });
      await post(hers, to, { content: 'said to Siri', nonce: `siri-${n}` });
      await post(hers, to, { content: 'read, or is it', notARead: n % 2 === 0, replyToId: dm === town.dms.open ? messages.hello! : null });
      await post(hers, to, undefined, withFile({ content: 'shared', nonce: `file-${n}`, notARead: false }));
      await post(world.siri(who!, { upl: undefined }), to, undefined, withFile({ content: 'from an older app' }));
      await post(hers, `/channels/${dm}/poke`, { pokeType: 'wave' });
      // Nothing of it was a look at the conversation.
      await get(who!, '/users/@me/channels');
    }
    const [hers, old] = [world.siri(nick), world.siri(nick, { upl: undefined })];
    const open = `/channels/${town.dms.open}/messages`;
    again('dm-send', 'poke');
    for (const body of [{ forwardFromMessageId: messages.hello! }, { content: 'look', forwardFromMessageId: '7' }, { forwardFromMessageId: null }, { stickerId: sticker }, { poll }, { content: '' }, {}, 'text', null] as Json[]) await post(hers, open, body);
    await post(hers, open, undefined, withFile({ forwardFromMessageId: messages.hello! }));
    for (const channel of [...Object.values(channels), ...Object.values(threads), '7']) {
      await post(hers, `/channels/${channel}/messages`, { content: 'to everyone' });
      await post(hers, `/channels/${channel}/messages`, undefined, withFile());
      await post(hers, `/channels/${channel}/poke`, { pokeType: 'poke' });
    }
    // However a form is called, and wherever it goes.
    const { raw } = withFile({ content: 'x' });
    for (const kind of ['multipart/form-data', 'Multipart/Form-Data; boundary=x', ' multipart/mixed', 'application/json, multipart/x', 'application/json; x=multipart/', 'multipart', 'text/plain', '']) {
      for (const who of [hers, old]) for (const path of [open, `/channels/${town.dms.open}/poke`]) await post(who, path, undefined, { raw: raw!, headers: { 'content-type': kind } });
      await twin.call(hers, 'GET', '/users/@me/channels', undefined, { headers: { 'content-type': kind } });
    }
    // Only these three, letter for letter.
    for (const id of ['x', '%31', '-1', '1.5', '1%20', '', '%D9%A3', '99999999999999999999999999']) for (const what of ['messages', 'poke', 'messages/', 'pins']) await post(hers, `/channels/${id}/${what}`, { content: 'x' });
    for (const path of ['/users/@me/channels/', '/users/%40me/channels', '/users/@me/channels?limit=1', '/users/@me', `${open}?limit=2`]) await get(hers, path);
    // Without Node, whoever may load something may also ask whether it is there.
    for (const method of [...(twin.alone ? [] : ['HEAD']), 'PUT', 'PATCH', 'DELETE']) await twin.call(hers, method, '/users/@me/channels');
    // Over at once, for each of them that was made with this sign-in.
    await change(`UPDATE sessions SET revoked_at = now() WHERE id = ${nick.session}`);
    for (const who of [hers, old]) await get(who, '/users/@me/channels');
    await change(`UPDATE sessions SET revoked_at = NULL WHERE id = ${nick.session}`);
    await get(hers, '/users/@me/channels');
    await post(nick, '/auth/logout');
    for (const who of [hers, old]) await get(who, '/users/@me/channels');
    await post(hers, open, { content: 'too late' });
  },
};

/** What a bot does like a person, and where it isn't one. */
const robot: Story = {
  name: 'who is let in: a bot, until it is none any more',
  more: haveCalled,
  async tell({ get, post, delete: remove, again, change, meanwhile, world, town: { bob, olga, nick, garden, channels, dms } }) {
    const general = `/channels/${channels.general}/messages`;
    // It may say the same each time, and only hears it again.
    for (let n = 0; n < 2; n++) await post(bob, general, { content: 'every hour', nonce: 'mine' });
    for (let n = 0; n < 2; n++) await post(bob, general, undefined, withFile({ content: 'a picture', nonce: 'mine' }));
    await post(bob, `/channels/${dms.open}/messages`, { content: 'not in there' });
    for (const channel of [channels.forum, channels.link, channels.club, channels.voice]) await post(bob, `/channels/${channel}/messages`, { content: 'and there' });
    await get(bob, general);
    // Somebody takes the token away, or the one it belongs to is banned, while it comes in.
    const back = `UPDATE users SET bot_token_hash = encode(sha256('${bob.token.slice(4)}'), 'hex'), banned_at = NULL, deleted_at = NULL, bot_owner_id = ${olga.id} WHERE id = ${bob.id}; UPDATE users SET banned_at = NULL WHERE id = ${olga.id}`;
    for (const what of [
      'true', `UPDATE users SET bot_token_hash = 'another' WHERE id = ${bob.id}`, `UPDATE users SET banned_at = now() WHERE id = ${bob.id}`, `UPDATE users SET deleted_at = now() WHERE id = ${bob.id}`,
      `UPDATE users SET banned_at = now() WHERE id = ${olga.id}`, `UPDATE users SET bot_owner_id = ${nick.id} WHERE id = ${bob.id}`, `UPDATE users SET bot_owner_id = ${bob.id} WHERE id = ${bob.id}`,
    ]) {
      for (const [table, join, leave] of [['voice_states', 'voice/join', 'voice'], ['stage_participants', 'stage/join', 'stage/leave']] as const) {
        const at = `/channels/${join.startsWith('voice') ? channels.voice : channels.stage}`;
        again();
        await meanwhile(`INSERT ON ${table}`, `${what === 'true' ? 'NULL' : what}; RETURN NEW`, () => post(bob, `${at}/${join}`));
        await get(bob, `/guilds/${garden}`);
        await change(back);
        await (join.startsWith('voice') ? remove(bob, `${at}/${leave}`) : post(bob, `${at}/${leave}`));
      }
    }
    // With a token that is none of its own any more it gets nowhere.
    await change(`UPDATE users SET bot_token_hash = NULL WHERE id = ${bob.id}`);
    await get(bob, '/guilds');
    await get(world.siri(nick), '/guilds');
  },
};

export default [everywhere, nowhere, siri, robot];
