/** What whoever runs the server has it do by hand: `zekktris …` in its container
 *  (ops/zekktris.sh, scripts/). */
import { createCipheriv, randomBytes } from 'node:crypto';
import { change, sealed, secondFactor, SECRET } from '../browser';
import type { Row } from '../side';
import type { Story } from '../twin';

const MINUTE = 60_000;
const PASSWORD = 'correct horse battery';

const admins: Story = {
  name: 'by hand: an admin',
  more(w, { nick, otto }) {
    change(w, otto, { email_verified: false, email_proven_at: null });
    w.person('robot', { is_bot: true, bot_owner_id: nick.id });
  },
  async tell({ command, change: store, get, post, world, town: { nick, otto, ban, dan, stan } }) {
    const create = (email: string, more: string[] = [], input = `${PASSWORD}\n`) => command(['create-admin', '--email', email, ...more], { input });
    const at = `${world.number}.example.test`;
    await command(['create-admin', '--check']);
    await create(stan.email);
    await store('UPDATE users SET is_admin = false');
    await command(['create-admin', '--check']);

    await command(['create-admin'], { input: PASSWORD });
    await create('nobody');
    for (const input of ['', '\nafter an empty line', 'short\n']) await create(`first@${at}`, [], input);
    for (const more of [['--username', 'A b'], ['--username', `nick_${world.number}`], ['--display-name', 'x'.repeat(33)]]) await create(`first@${at}`, more);
    await create(`The.First+1@${at.toUpperCase()}`, ['--create-only'], `${PASSWORD}\r\nand more`);
    await create(`the.first+1@${at}`, ['--create-only']);
    await create(`the.first+1@${at}`, [], '');
    for (const more of [[], [], ['--username=own_name', '--display-name=Own Name']]) await create(`a@${more.length}${world.id()}.${at}`, more);

    await create(nick.email, [], '');
    await create(otto.email);
    await create(otto.email, ['--promote-unverified']);
    await create(ban.email);
    await create(`robot.${world.number}@example.test`);
    await create(dan.email);
    await command(['create-admin', '--check']);
    await post(null, '/auth/login', { email: `the.first+1@${at}`, password: PASSWORD });
    await get(nick, '/users/@me');
  },
};

/** With the key before this one. */
const before = randomBytes(32);
function sealedBefore(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', before, iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return `enc:v1:${[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join(':')}`;
}
const LOST = `enc:v1:${'A'.repeat(16)}:${'A'.repeat(22)}:AAAA`;

const keys: Story = {
  name: 'by hand: a new key for what is under seal',
  more(w, { nick, nora, olga, otto, pete, adam, kid }) {
    secondFactor(w, nick, { totp_secret: sealedBefore(SECRET) });
    secondFactor(w, nora, { totp_secret: SECRET });
    secondFactor(w, olga);
    secondFactor(w, pete, { totp_secret: LOST });
    for (const [name, secret] of [['old', sealedBefore('zkbsec_1')], ['plain', 'zkbsec_2'], ['right', sealed('zkbsec_3')], ['lost', LOST], ['none', null]] as const) {
      w.person(`robot${name}`, { is_bot: true, bot_owner_id: nick.id, bot_event_secret: secret });
    }
    for (const [who, code] of [[nick, sealedBefore('code 1')], [nora, 'code 2'], [otto, sealed('code 3')], [adam, LOST]] as const) w.add('user_recovery_codes', { user_id: who.id, code_hash: code });
    w.add('user_recovery_codes', { user_id: kid.id, code_hash: sealedBefore('code 4'), used_at: w.at(-MINUTE) });
  },
  async tell({ command }) {
    await command(['reencrypt-fields'], { settings: { FIELD_ENCRYPTION_KEY: '' }, inOwnWords: true });
    for (let times = 0; times < 2; times++) await command(['reencrypt-fields'], { settings: { FIELD_ENCRYPTION_KEYS_OLD: `${randomBytes(32).toString('hex')}, ${before.toString('hex')}` } });
  },
};

const calls: Story = {
  name: 'by hand: whether calls work',
  more(w, { channels }) {
    for (const [n, minutes] of [-9, -11, -11, 1].entries()) w.talks(w.person(`caller${n}`), channels.voice, { joined_at: w.at(minutes * MINUTE) });
  },
  async tell({ command, livekitAnswers }) {
    const look = (settings?: Record<string, string>) => command(['voice-health'], { settings });
    await look();
    const rooms = (...all: Row[]) => livekitAnswers('ListRooms', { body: JSON.stringify({ rooms: all }) });
    rooms();
    await look();
    rooms({ name: 'g1-c2', num_participants: 3, num_publishers: 2 }, { name: 'dm-c3', num_participants: 1 }, { name: 'empty' });
    await look();
    for (const status of [401, 403, 404, 500, 503, 0]) {
      livekitAnswers('ListRooms', { status, body: '{"code":"internal","msg":"no"}' });
      await look();
    }
    livekitAnswers('ListRooms', { body: '<html>' });
    await look();
    for (const address of ['http://127.0.0.1:1', '']) await look({ LIVEKIT_HTTP_URL: address });
    await look({ LIVEKIT_API_KEY: '', LIVEKIT_API_SECRET: '' });
  },
};

const checks: Story = {
  name: 'by hand: whether the server could start',
  async tell({ command }) {
    const may = (settings: Record<string, string>, ...more: string[]) => command(['check', ...more], { settings, inOwnWords: true });
    await may({});
    await may({}, '--settings');
    await may({ UPLOAD_DIR: '/dev/null/uploads' });
    await may({ REDIS_URL: 'redis://127.0.0.1:1' });
    await may({ DATABASE_URL: 'postgres://test:test@127.0.0.1:1/nothing' });
    await may({ DATABASE_URL: 'postgres://test:test@127.0.0.1:1/nothing' }, '--settings');
    const weak = 'x'.repeat(31);
    const wrong: Array<Record<string, string>> = [
      { JWT_SECRET: weak },
      { JWT_SECRET: '' },
      { JWT_SECRET: weak.repeat(2), JWT_REFRESH_SECRET: weak.repeat(2) },
      { LIVEKIT_API_KEY: '' },
      { LIVEKIT_API_KEY: 'devkey' },
      { VAPID_PRIVATE_KEY: 'A'.repeat(42) },
      { ALLOW_REGISTRATION: 'perhaps' },
      { FIELD_ENCRYPTION_KEY: 'abc' },
    ];
    for (const settings of wrong) await may(settings, '--settings');
  },
};

export default [admins, keys, calls, checks];
