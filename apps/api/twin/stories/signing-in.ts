import { change, device, from, kept, mail, PASSWORD, passwords, sealed, SECRET, secondFactor, shown, signedIn, type Device } from '../browser';
import type { Story } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const LOGIN = '/auth/login';
const SESSIONS = '/users/@me/sessions';
const LIMITS = ['login-ip', 'login-email', 'login-2fa-user'];

const code = (steps = 0) => shown(SECRET, steps);

const byPassword: Story = {
  name: 'signing in: with a password',
  more(world, { nick, otto, family }) {
    passwords(world);
    change(world, nick, { email_verified: false, date_of_birth: '1999-12-31' });
    change(world, otto, { banned_at: world.at(-2 * HOUR), banned_until: world.at(-1000) });
    change(world, family.gus, { banned_at: world.at(-2 * HOUR), banned_until: world.at(HOUR) });
    change(world, family.gil, { password_hash: 'bot-account-no-password-login' });
  },
  async tell({ get, post, again, world, town }) {
    const signIn = (who: Person, more = {}, headers = {}) => post(null, LOGIN, { email: mail(world, who), password: PASSWORD, ...more }, { headers });
    for (const who of [...town.everyone, ...Object.values(town.family)]) {
      again(...LIMITS);
      const answer = await signIn(who);
      if (answer.status === 200) await get(signedIn(who, answer), '/users/@me');
      // Only who knows the password hears that somebody is banned.
      await signIn(who, { password: 'wrong' });
    }
    const { nick, kid, nora } = town;
    again(...LIMITS);
    for (const password of ['correct horse ', 'Correct horse', 'x', ' ', 'é', 'x'.repeat(1024)]) await signIn(nick, { password });
    for (const email of ['nobody@example.test', ` ${mail(world, nick).toUpperCase()}\n`, `\u212Aid.${world.number}@example.test`, 'nick', 'a@b', 'jörg@example.test', `${'x'.repeat(250)}@example.test`]) {
      await signIn(nick, { email });
    }
    await signIn(kid, { code: '123456', deviceName: 'unknown' });
    again(...LIMITS);
    for (const agent of ['', ' ', 'Mozilla/5.0 (é)', 'x'.repeat(600), `${'x'.repeat(511)}é`]) await signIn(nora, {}, { 'user-agent': agent });
    await post(null, LOGIN, { email: mail(world, nora), password: PASSWORD }, { headers: { 'user-agent': ['one', 'two'] } });
    for (const address of ['203.0.113.9', '2001:DB8::1', '::ffff:1.2.3.4', '1.2.3.4, 5.6.7.8', 'unknown']) await signIn(nora, {}, { 'x-forwarded-for': address });
    await signIn(nora, {}, { 'x-real-ip': '198.51.100.7' });
    await get(nora, SESSIONS);
    await post(null, LOGIN, { email: mail(world, nora), password: PASSWORD, code: '1' }, { shaken: true, fresh: LIMITS });
  },
};

const tooOften: Story = {
  name: 'signing in: too often',
  more: passwords,
  async tell({ post, again, world, town }) {
    const signIn = (who: Person, password: string, address: string) => post(null, LOGIN, { email: mail(world, who), password }, { headers: { 'x-forwarded-for': address } });
    const { nick, nora, bea } = town;
    // From anywhere: ten of one account, unless one of them is right.
    for (let n = 0; n < 9; n++) await signIn(nick, 'wrong', `198.51.100.${n}`);
    await signIn(nick, PASSWORD, '198.51.100.9');
    for (let n = 0; n < 11; n++) await signIn(nick, 'wrong', `198.51.100.${n}`);
    await signIn(nick, PASSWORD, '198.51.100.9');
    await signIn(nora, PASSWORD, '198.51.100.9');
    // From one place, though it has many addresses: fifty of whomever.
    for (let n = 0; n < 52; n++) await post(null, LOGIN, { email: `${n}@example.test`, password: 'x' }, { headers: { 'x-forwarded-for': `2001:db8:0:${n % 2 ? '7' : '0007'}::${n}` } });
    await signIn(bea, PASSWORD, '2001:db8:0:7:ffff::');
    await signIn(bea, PASSWORD, '2001:db8:0:8::');
    for (const address of ['::ffff:1.2.3.4', '::ffff:102:304', '::1', '1::', '1:2:3:4:5:6:7:8', 'fe80::1%eth0', '::ffff:1.2.3.400', '01.2.3.4', ':::']) await signIn(bea, PASSWORD, address);
    again(...LIMITS);
  },
};

const RECOVERY = ['ABCD-EFGH-IJKL-MNOP', 'QRST-UVWX-YZ23-4567', '2222-3333-4444-5555', 'AAAA-BBBB-CCCC-DDDD'];

const withACode: Story = {
  name: 'signing in: with a second factor',
  more(world, town) {
    const { nick, nora, bea, otto, pete, kid, mona, ban, dan } = town;
    passwords(world);
    secondFactor(world, nick, {}, ...RECOVERY);
    // From before they were encrypted, and with a key that is lost.
    secondFactor(world, nora, { totp_secret: SECRET });
    world.add('user_recovery_codes', { user_id: nora.id, code_hash: kept(RECOVERY[0]!) });
    world.add('user_recovery_codes', { user_id: nora.id, code_hash: `enc:v1:${'A'.repeat(16)}:${'A'.repeat(22)}:AAAA` });
    world.add('user_recovery_codes', { user_id: nora.id, code_hash: sealed(kept(RECOVERY[1]!)), used_at: world.at(-HOUR) });
    secondFactor(world, bea, { totp_secret: null });
    secondFactor(world, otto, { totp_enabled: false });
    secondFactor(world, pete, { totp_secret: `enc:v1:${'A'.repeat(16)}:${'A'.repeat(22)}:AAAA` });
    // Has used one from the future.
    secondFactor(world, kid, { totp_last_step: String(Math.floor(world.now / 30_000) + 1000) }, RECOVERY[0]!);
    for (const who of [mona, ban, dan]) secondFactor(world, who);
  },
  async tell({ get, post, again, atOnce, change: store, meanwhile, databaseRefuses, world, town }) {
    const { nick, nora, bea, otto, pete, kid, mona, ban, dan } = town;
    const signIn = (who: Person, code?: string, more = {}) => post(null, LOGIN, { email: mail(world, who), password: PASSWORD, ...(code === undefined ? {} : { code }), ...more });
    for (const who of [nick, nora, bea, otto, pete, kid, ban, dan]) {
      await signIn(who);
      await signIn(who, undefined, { password: 'wrong' });
    }
    again(...LIMITS);
    await signIn(nick, await code(), { password: 'wrong' });
    // Each once, and none that is older.
    for (const steps of [-2, 2, -1, -1, 0, 0, -1, 1, 0]) {
      again(...LIMITS);
      await signIn(nick, await code(steps));
    }
    const now = await code();
    const answer = await signIn(nora, `${now.slice(0, 3)} ${now.slice(3)}\n`);
    await get(signedIn(nora, answer), '/users/@me/totp');
    for (const odd of ['12345', '1234567', 'abcdef', '１２３４５６', '000000', ' ', '-']) {
      again(...LIMITS);
      await signIn(nora, odd);
    }
    // Written down, and typed in some way or other.
    for (const [who, typed] of [
      [nick, RECOVERY[0]!], [nick, RECOVERY[0]!], [nick, ' qrst uvwx-yz23\t4567 '], [nick, RECOVERY[2]!.replaceAll('-', '')], [nick, RECOVERY[3]!.slice(0, -1)],
      [nora, RECOVERY[0]!], [nora, RECOVERY[1]!], [nora, RECOVERY[2]!], [bea, await code()], [otto, 'whatever'], [pete, await code()], [pete, RECOVERY[0]!], [kid, await code()], [kid, RECOVERY[0]!], [ban, await code()], [dan, await code()],
    ] as const) {
      again(...LIMITS);
      await signIn(who, typed);
    }
    // At the same moment, too, each is good once: the others have seen it unused.
    for (const [table, typed] of [['user_recovery_codes', RECOVERY[3]!], ['users', await code()]] as const) {
      again(...LIMITS);
      await store(`UPDATE users SET totp_last_step = NULL WHERE id = ${nick.id}`);
      await meanwhile(`UPDATE ON ${table}`, 'PERFORM pg_sleep(0.3); RETURN NEW', () => atOnce(3, null, 'POST', LOGIN, { email: mail(world, nick), password: PASSWORD, code: typed }));
    }
    // Five tries, whatever the password's limit says.
    for (let n = 0; n < 7; n++) {
      again('login-ip', 'login-email');
      await signIn(mona, '000000');
    }
    await signIn(mona, await code());
    again('login-2fa-user');
    await signIn(mona, await code());
    await store(`UPDATE users SET totp_last_step = NULL WHERE id = ${nick.id}`);
    for (let n = 0; n < 3; n++) await signIn(nick, '000000');
    await signIn(nick, await code());
    // It goes wrong in the end. The code has been used by then, and only once.
    again(...LIMITS);
    await store(`UPDATE users SET totp_last_step = NULL WHERE id = ${nick.id}`);
    await databaseRefuses('INSERT ON sessions');
    const last = await code();
    await signIn(nick, last);
    await databaseRefuses(null);
    await signIn(nick, last);
  },
};

const elsewhere = new WeakMap<World, Record<'first' | 'second' | 'third' | 'fourth' | 'over', Device>>();

/** A browser in which somebody was signed in before. */
const afterAnother: Story = {
  name: 'signing in: after somebody else',
  more(world, { nick, nora, bea, otto }) {
    passwords(world);
    const devices = { first: device(world, nick), second: device(world, nick), third: device(world, bea), fourth: device(world, bea), over: device(world, otto, { revoked_at: world.at(-HOUR) }) };
    elsewhere.set(world, devices);
    world.phone(nick, 'ios', 'abc1', { session_id: devices.first.session });
    world.browser(nick, '201', { session_id: devices.first.session });
    world.browser(nora, '201');
  },
  async tell({ get, post, world, town }) {
    const { nora, bea } = town;
    const { first, second, third, fourth, over } = elsewhere.get(world)!;
    const signIn = (device: Device | null, ended?: string) => post(null, LOGIN, { email: mail(world, nora), password: PASSWORD }, {
      headers: { ...(device && { cookie: device.cookie }), ...(ended !== undefined && { 'x-ended-session': ended }) },
    });
    // Signed out there, and we are told only now.
    await signIn(first, first.session);
    await get(first, SESSIONS);
    // The cookie is somebody else's by now.
    await signIn(second, first.session);
    await get(second, SESSIONS);
    // Said nothing about it.
    await signIn(third);
    await signIn(third, '');
    await signIn(null, first.session);
    await signIn(over, over.session);
    const renewed = signedIn(bea, await post(null, '/auth/refresh', undefined, from(fourth)));
    await signIn(fourth, renewed.session);
    await get(bea, SESSIONS);
    for (const who of [first, second, third, renewed]) await post(null, '/auth/refresh', undefined, from(who));
  },
};

const withWidgets = new WeakMap<World, Record<'ended' | 'expired' | 'fine' | 'unknown' | 'borrowed' | 'often', Device>>();

const forWidgets: Story = {
  name: 'signing in: the token of the widgets',
  more(world, { nick, nora, bea, otto, mona, family }) {
    change(world, family.gus, { banned_at: world.at(-2 * HOUR), banned_until: world.at(-1000) });
    withWidgets.set(world, {
      ended: device(world, nick, { revoked_at: world.at(-HOUR) }), expired: device(world, bea, { expires_at: world.at(-HOUR) }), fine: device(world, bea),
      unknown: { ...otto, cookie: '', token: `Bearer ${world.token(otto.id, '12345')}` }, borrowed: { ...otto, cookie: '', token: `Bearer ${world.token(otto.id, mona.session)}` }, often: device(world, nora),
    });
  },
  async tell({ get, post, world, town }) {
    const TOKEN = '/auth/intent-token';
    const all = withWidgets.get(world)!;
    for (const who of [...town.everyone, town.family.gus, ...Object.values(all), null]) await post(who, TOKEN);
    const { token } = (await post(all.fine, TOKEN)).json as { token: string };
    for (const path of ['/users/@me/channels', '/users/@me', SESSIONS]) {
      for (const kind of ['Intent', 'Bearer']) await get({ ...all.fine, token: `${kind} ${token}` }, path);
    }
    await post({ ...all.fine, token: `Intent ${token}` }, TOKEN);
    await post(all.often, TOKEN, { any: 'thing' }, { shaken: true, fresh: ['intent-token-user'] });
    for (let n = 0; n < 31; n++) await post(all.often, TOKEN);
  },
};

/** They have shown who they are. While their session begins, somebody changes
 *  the password, or bans them. */
const shutOut: Story = {
  name: 'signing in: shut out in this moment',
  more: passwords,
  async tell({ get, post, meanwhile, world, town }) {
    const { nick, nora, bea, kid, mona, otto, pete } = town;
    const asTheyBegin = (what: string, ask: () => Promise<unknown>) => meanwhile('INSERT ON sessions', `UPDATE users SET ${what} WHERE id = NEW.user_id; RETURN NEW`, ask);
    const another = "password_hash = 'another'";
    for (const [who, what] of [
      [nick, another], [nora, 'banned_at = now()'], [kid, 'deleted_at = now()'], [bea, "banned_at = now(), banned_until = '2026-01-01'"], [mona, "bio = 'hello'"],
    ] as const) {
      await asTheyBegin(what, () => post(null, LOGIN, { email: mail(world, who), password: PASSWORD }));
      await get(who, SESSIONS);
    }
    const { code } = (await post(otto, '/auth/quick-login/create')).json as { code: string };
    await asTheyBegin(another, () => post(null, '/auth/quick-login/redeem', { code }));
    await post(null, '/auth/quick-login/redeem', { code });
    const { userCode, deviceCode } = (await post(null, '/auth/device-login/start', {})).json as { userCode: string; deviceCode: string };
    await post(pete, '/auth/device-login/approve', { userCode });
    await asTheyBegin(another, () => post(null, '/auth/device-login/poll', { deviceCode }));
    await post(null, '/auth/device-login/poll', { deviceCode });
    for (const who of [otto, pete]) await get(who, SESSIONS);
  },
};

export default [byPassword, tooOften, withACode, afterAnother, forWidgets, shutOut] satisfies Story[];
