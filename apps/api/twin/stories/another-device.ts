/** Signing in with the help of a device that is signed in already: it shows a
 *  code, or is asked whether the other one may. */
import { device, from, mail, PASSWORD, passwords, sha256, signedIn, type Device } from '../browser';
import type { Answer } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';

const HOUR = 3_600_000;
const QUICK = '/auth/quick-login';
const LOGIN = '/auth/device-login';
const LIMITS = ['quicklogin-create', 'quicklogin-redeem-ip', 'devicelogin-start-ip', 'devicelogin-poll-ip', 'devicelogin-lookup-user', 'devicelogin-decide-user'];

const devices = new WeakMap<World, Record<string, Device>>();
/** Right before the new session is there. */
const asItEnds = ({ session }: Person) => ['INSERT ON sessions', `UPDATE sessions SET revoked_at = now() WHERE id = ${session}; RETURN NEW`] as const;
const said = (answer: Answer) => answer.json as { code: string; userCode: string; deviceCode: string };

const byCode: Story = {
  name: 'another device: by a code that is typed in',
  more(world, { nick, nora, otto, bea, dan, ban }) {
    passwords(world);
    devices.set(world, {
      ended: device(world, nick, { revoked_at: world.at(-HOUR) }), thief: device(world, otto), owner: device(world, otto), browser: device(world, nora), stolen: device(world, otto),
      beas: device(world, bea),
    });
    world.add('password_resets', { id: world.id(), user_id: bea.id, token_hash: sha256('mailed'), expires_at: world.at(HOUR) });
    for (const [code, whose] of [['1', '12345'], ['2', dan.id], ['3', ban.id]] as const) world.redis.push(['SET', `zekktris:quicklogin:code:${code}`, whose, 'EX', '90']);
  },
  async tell(twin) {
    const { get, post, delete: remove, again, change, meanwhile, forget, forB, atOnce, redisRefuses, databaseRefuses, world, town } = twin;
    const { nick, nora, bea, kid } = town;
    const { ended, thief, owner, browser, stolen, beas } = devices.get(world)! as Record<'ended' | 'thief' | 'owner' | 'browser' | 'stolen' | 'beas', Device>;
    const create = async (who: Person | null) => said(await post(who, `${QUICK}/create`)).code;
    const redeem = (code: string, more: Record<string, string> = {}) => post(null, `${QUICK}/redeem`, { code }, { headers: more });
    for (const who of [...town.everyone, ...town.bots, ...Object.values(town.family), null, ended]) {
      again(...LIMITS);
      const code = await create(who);
      if (code) await get(signedIn(who!, await redeem(code)), '/users/@me/sessions');
      await post(who, `${QUICK}/cancel`);
    }
    again(...LIMITS);
    // Only the last one, and only once.
    const first = await create(nick);
    const second = await create(nick);
    for (const code of [first, second, second, '1', '2', '3', '3', 'x', '\u{a0}']) await redeem(code);
    again(...LIMITS);
    const left = await create(nick);
    for (let n = 0; n < 2; n++) await post(nick, `${QUICK}/cancel`);
    await redeem(left);
    const typed = (code: string) => ` ${code.slice(0, 4)} ${code.slice(4, 8)}\u{a0}${code.slice(8)}\n`;
    const inGroups = await create(nick);
    await post(null, `${QUICK}/redeem`, { code: `${inGroups.slice(0, 8)}-${inGroups.slice(8)}` }, { bodyForB: { code: `${forB(inGroups).slice(0, 8)}-${forB(inGroups).slice(8)}` } });
    await post(null, `${QUICK}/redeem`, { code: typed(inGroups) }, { bodyForB: { code: typed(forB(inGroups)) } });
    // Two at once: one of them gets in.
    await atOnce(3, null, 'POST', `${QUICK}/redeem`, { code: await create(nora) });
    // In a browser where somebody has signed out.
    await redeem(await create(bea), { cookie: browser.cookie, 'x-ended-session': browser.session, 'user-agent': 'Mozilla/5.0 (é)' });
    await get(browser, '/users/@me/sessions');
    // What a thief has prepared is good for nothing once they are out.
    again(...LIMITS);
    const prepared = await create(thief);
    await remove(owner, `/users/@me/sessions/${thief.session}`);
    await redeem(prepared);
    const another = await create(stolen);
    await remove(owner, '/users/@me/sessions');
    await redeem(another);
    // Also a code that nobody remembers, so that it can't be cancelled.
    let password = PASSWORD;
    for (const out of [
      (at) => post(at, '/auth/logout', {}, from(at)),
      (at) => remove(beas, `/users/@me/sessions/${at.session}`),
      () => remove(beas, '/users/@me/sessions'),
      () => post(beas, '/users/@me/password', { currentPassword: password, newPassword: (password = 'another one') }),
      () => post(null, '/auth/reset-password', { token: 'mailed', newPassword: PASSWORD }),
    ] as Array<(at: Device) => Promise<Answer>>) {
      again(...LIMITS);
      const at = signedIn(bea, await post(null, '/auth/login', { email: mail(world, bea), password }));
      const code = await create(at);
      forget(/^zekktris:quicklogin:user:/);
      await out(at);
      await redeem(code);
    }
    // They are thrown out in the very moment in which the code is used.
    const used = await create(owner);
    await meanwhile(...asItEnds(owner), () => redeem(used));
    // Something happens while it waits.
    for (const [who, what, back] of [[nora, 'banned_at = now()', 'banned_at = NULL'], [kid, 'deleted_at = now()', 'deleted_at = NULL']] as const) {
      const code = await create(who);
      await change(`UPDATE users SET ${what} WHERE id = ${who.id}`);
      await redeem(code);
      await change(`UPDATE users SET ${back} WHERE id = ${who.id}`);
      await redeem(code);
    }
    // It goes wrong in the end, and is used up all the same.
    again(...LIMITS);
    const last = await create(nick);
    await databaseRefuses('INSERT ON sessions');
    await redeem(last);
    await databaseRefuses(null);
    await redeem(last);
    const waiting = await create(nick);
    redisRefuses(/quicklogin:/);
    await create(nick);
    await redeem(waiting);
    await post(nick, `${QUICK}/cancel`);
    redisRefuses(null);
    await redeem(waiting);
  },
};

const wrongCodes: Story = {
  name: 'another device: by a code, with something wrong',
  async tell({ post, again, town }) {
    const { nick, nora } = town;
    await post(nick, `${QUICK}/create`, { any: 'thing' }, { shaken: true, fresh: LIMITS });
    await post(nick, `${QUICK}/cancel`, { any: 'thing' }, { shaken: true });
    await post(null, `${QUICK}/redeem`, { code: '0123456789012345' }, { shaken: true, fresh: LIMITS });
    again(...LIMITS);
    for (let n = 0; n < 16; n++) await post(nora, `${QUICK}/create`);
    await post(nick, `${QUICK}/create`);
    for (let n = 0; n < 16; n++) await post(null, `${QUICK}/redeem`, { code: String(n) }, { headers: { 'x-forwarded-for': `2001:db8:0:7::${n}` } });
    await post(null, `${QUICK}/redeem`, { code: '1' }, { headers: { 'x-forwarded-for': '2001:db8:0:8::' } });
  },
};

const start = async (twin: Twin, body = {}, headers: Record<string, string> = {}) => {
  twin.again(...LIMITS);
  return said(await twin.post(null, `${LOGIN}/start`, body, { headers }));
};

const whoAsks: Story = {
  name: 'another device: what is said about the one that asks',
  async tell(twin) {
    const { post, town } = twin;
    const { nick } = town;
    const seen = async (body: { deviceName?: string }, asks: Record<string, string>, looks: Record<string, string> = {}) => {
      const { userCode } = await start(twin, body, asks);
      await post(nick, `${LOGIN}/lookup`, { userCode }, { headers: looks });
    };
    for (const deviceName of [
      'Pixel 9', '', ' ', '  My \t Mac\n ', 'é', 'Jörgs Büro ✓ PC', '\u202Egnp.exe', '<b>"\\\'&', 'x'.repeat(64), `${'x'.repeat(47)}  y`, ` ${'xy '.repeat(20)}`, '\u0000a', '~\u007f', '😀'.repeat(32), '😀'.repeat(33),
    ]) await seen({ deviceName }, {});
    for (const agent of [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 zekktris-desktop/2.0.0', 'Zekktris/17 CFNetwork/1568.100.1 Darwin/24.0.0', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari', 'IPAD', 'iPod', 'Mozilla/5.0 (Linux; Android 15) Chrome/130', 'okhttp/4 ANDROID', 'Mozilla/5.0 (X11) Chrome/130 Electron/33',
      'Mozilla/5.0', 'chrome', 'Safari', 'x firefox x', 'curl/8.7.1', '', ' ', 'é', `${'x'.repeat(508)}iPad`, `${'x'.repeat(509)}iPad`, '"\\/\u0009',
    ]) await seen({}, { 'user-agent': agent });
    for (const language of ['de-DE,de;q=0.9', 'en', 'en_US', '*', '', ' en-GB ;q=1', 'x'.repeat(36), 'abcdefghi', 'de-DE-1996', `${'a-'.repeat(17)}a`, `${'a-'.repeat(17)}ab`, ', en', ';en', 'zh-Hant-TW', 'é', 'de-', '-de']) await seen({}, { 'accept-language': language });
    for (const [asks, looks] of [
      ['203.0.113.7', '203.0.113.200'], ['203.0.113.7', '203.0.114.7'], ['203.0.113.7', '203.0.113.7'], ['1.2.3.4', '1.2.03.4'], ['1.2.3', '1.2.3.4'], ['1.2.3.4567', '1.2.3.4'],
      ['2001:db8:1:2::1', '2001:0DB8:1:ffff::'], ['2001:db8:1::', '2001:db8:2::'], ['::1', '::2'], ['::ffff:1.2.3.4', '1.2.3.5'], ['::ffff:1.2.3.4', '::FFFF:1.2.3.5'], ['::ffff:1.2.3.4', '::ffff:5.6.7.8'], ['1:2:3:4:5:6:1.2.3.4', '1:2:3::'],
      ['fe80::1%eth0', 'fe80::2%en1.2'], ['[2001:db8:1::1]', '2001:db8:1::2'], ['unknown', 'unknown'], ['unknown', 'other'], ['1:2:3:4:5:6:7:8:9', '1:2:3::'], ['1:2:3:4:5:6::7:8:9', '1:2:3::'], ['1::2::3', '1::'], ['::1.2.3.400', '::1'], ['1:2:3:4:5:6:7::', '1:2:3::'],
      ['::2:3:4:5:6:7:8', '0:2:3::'], ['1:2:3:4:5::7:8', '1:2:3::'], ['12345::', '1::'], ['g::', 'g::1'], ['1:2:3', '1:2:3::'], ['::', '0:0:0:9::'], [':', '::'], ['1.2.3.4:80', '1:2::'],
    ] as const) await seen({}, { 'x-forwarded-for': asks }, { 'x-forwarded-for': looks });
    // However it is typed.
    const { userCode } = await start(twin, { deviceName: 'here' });
    const other = twin.forB(userCode);
    for (const typed of [
      (code: string) => code.toLowerCase(), (code: string) => ` ${code.replace('-', '')}\n`, (code: string) => code.replaceAll('0', 'o').replaceAll('1', 'l'), (code: string) => code.replaceAll('0', 'O').replaceAll('1', 'i'), (code: string) => `é${code.split('').join('.')}!`,
      (code: string) => `${code}0`, (code: string) => code.slice(1), () => '-', () => 'é', () => 'uuuu-uuuu',
    ]) await post(nick, `${LOGIN}/lookup`, { userCode: typed(userCode) }, { bodyForB: { userCode: typed(other) } });
    for (const who of [...town.everyone, ...town.bots, null]) await post(who, `${LOGIN}/lookup`, { userCode });
  },
};

/** As they are in Redis: by the code that is shown, and the one that isn't. */
function request(world: World, userCode: string, deviceCode: string, more: Record<string, unknown> = {}, raw?: string): void {
  const made = { userCode, declaredName: 'Büro', userAgent: null, platform: 'unknown', ipAddress: null, locale: null, createdAt: world.now - 60_000, expiresAt: world.now + 240_000, ...more };
  world.redis.push(['SET', `zekktris:devicelogin:uc:${userCode}`, sha256(deviceCode), 'EX', '240'], ['SET', `zekktris:devicelogin:req:${sha256(deviceCode)}`, raw ?? JSON.stringify(made), 'EX', '240']);
}
const secret = (name: string) => name.padEnd(43, '_');

const answers: Story = {
  name: 'another device: yes, no, and nothing yet',
  more(world, { nick, nora, bea, otto, dan }) {
    devices.set(world, { phone: device(world, nora), tablet: device(world, nora), ended: device(world, bea, { revoked_at: world.at(-HOUR) }), first: device(world, otto), browser: device(world, bea) });
    request(world, 'AB01SSFF', secret('typed'));
    request(world, 'SHQRT', secret('short'));
    request(world, 'EXPRED00', secret('over'), { expiresAt: world.now - 1 });
    for (const [n, raw] of ['x', '', 'null', '[]', '5', '{"userCode":5}'].entries()) request(world, `BROKEN0${n}`, secret(`broken${n}`), {}, raw);
    // How soon it may ask again.
    for (const [name, value] of [['soon', `${world.now + 200_000}:10`], ['later', `${world.now - 1000}:15`], ['last', `${world.now + 200_000}:30`], ['almost', `${world.now + 200_000}:27`], ['odd', 'x:y'], ['none', '']] as const) {
      request(world, name.toUpperCase(), secret(name));
      world.redis.push(['SET', `zekktris:devicelogin:poll:${sha256(secret(name))}`, value, 'EX', '240']);
    }
    // Said before the session was a part of it, for nobody, and for somebody who has gone.
    for (const [name, value] of [['old', `a:${nick.id}`], ['nobody', 'a:12345:12345'], ['gone', `a:${dan.id}:${dan.session}`], ['no', 'd'], ['borrowed', `a:${nick.id}:${nora.session}`]] as const) {
      world.redis.push(['SET', `zekktris:devicelogin:term:${sha256(secret(name))}`, value, 'EX', '60']);
    }
  },
  async tell(twin) {
    const { get, post, delete: remove, again, change, meanwhile, forget, atOnce, redisRefuses, redisIsSlow, databaseRefuses, world, town } = twin;
    const { nick, nora, bea, mona, kid } = town;
    const { phone, tablet, ended, first, browser } = devices.get(world)! as Record<'phone' | 'tablet' | 'ended' | 'first' | 'browser', Device>;
    const poll = (deviceCode: string, headers: Record<string, string> = {}) => post(null, `${LOGIN}/poll`, { deviceCode }, { headers });
    const lookup = (who: Person, userCode: string) => post(who, `${LOGIN}/lookup`, { userCode });
    const approve = (who: Person | null, userCode: string) => post(who, `${LOGIN}/approve`, { userCode });
    const deny = (who: Person | null, userCode: string) => post(who, `${LOGIN}/deny`, { userCode });
    // Whoever may say yes.
    for (const who of [...town.everyone, ...town.bots, ...Object.values(town.family), null, ended]) {
      const { userCode, deviceCode } = await start(twin, { deviceName: 'new' }, { 'user-agent': 'Mozilla/5.0 (é)' });
      const { status } = await approve(who, userCode);
      const answer = await poll(deviceCode);
      if (status === 200) await get(signedIn(who!, answer), '/users/@me');
    }
    // One answer, and it is fetched once.
    const yes = await start(twin);
    await poll(yes.deviceCode);
    await approve(nora, yes.userCode);
    for (const again of [approve, deny]) await again(nora, yes.userCode);
    await deny(nick, yes.userCode);
    await lookup(nora, yes.userCode);
    for (let n = 0; n < 2; n++) await poll(yes.deviceCode);
    await approve(nora, yes.userCode);
    const no = await start(twin);
    await deny(nick, no.userCode);
    for (const once of [approve, deny]) await once(nora, no.userCode);
    for (let n = 0; n < 2; n++) await poll(no.deviceCode);
    // More at one instant.
    again(...LIMITS);
    const wanted = await start(twin);
    redisIsSlow(/devicelogin:uc:/);
    await atOnce(3, nick, 'POST', `${LOGIN}/approve`, { userCode: wanted.userCode });
    redisIsSlow(null);
    await atOnce(3, null, 'POST', `${LOGIN}/poll`, { deviceCode: wanted.deviceCode });
    // The device is told to wait longer if it asks too soon.
    const eager = await start(twin);
    for (let n = 0; n < 7; n++) await poll(eager.deviceCode);
    forget(/^zekktris:devicelogin:poll:/);
    await poll(eager.deviceCode);
    for (const name of ['soon', 'later', 'last', 'almost', 'odd', 'none', 'typed', 'short', 'over', ...[0, 1, 2, 3, 4, 5].map((n) => `broken${n}`)]) await poll(secret(name));
    for (const name of ['old', 'nobody', 'gone', 'no', 'borrowed']) for (let n = 0; n < 2; n++) await poll(secret(name));
    again(...LIMITS);
    for (const typed of ['abo1ßff', 'ABO\u{131}ßﬀ', 'shqrt', 'EXPRED00', 'BROKEN00', 'BROKEN02', 'BROKEN05']) await lookup(nick, typed);
    again(...LIMITS);
    for (const code of ['EXPRED00', 'BROKEN00', 'BROKEN05', '-', 'é']) {
      await approve(nick, code);
      await deny(nick, code);
    }
    // Something happens between the answer and its being fetched.
    again(...LIMITS);
    for (const [who, what, back] of [[kid, 'banned_at = now()', 'banned_at = NULL'], [kid, 'deleted_at = now()', 'deleted_at = NULL']] as const) {
      const { userCode, deviceCode } = await start(twin);
      await approve(who, userCode);
      await change(`UPDATE users SET ${what} WHERE id = ${who.id}`);
      await poll(deviceCode);
      await change(`UPDATE users SET ${back} WHERE id = ${who.id}`);
      await poll(deviceCode);
    }
    const stolen = await start(twin);
    await approve(phone, stolen.userCode);
    await remove(tablet, `/users/@me/sessions/${phone.session}`);
    await poll(stolen.deviceCode);
    await approve(phone, (await start(twin)).userCode);
    const fetched = await start(twin);
    await approve(mona, fetched.userCode);
    await meanwhile(...asItEnds(mona), () => poll(fetched.deviceCode));
    const expired = await start(twin);
    await approve(tablet, expired.userCode);
    await change(`UPDATE sessions SET expires_at = '${world.at(-1000)}' WHERE id = ${tablet.session}`);
    await poll(expired.deviceCode);
    // In a browser where somebody has signed out.
    const here = await start(twin);
    await approve(first, here.userCode);
    await poll(here.deviceCode, { cookie: browser.cookie, 'x-ended-session': browser.session });
    await get(browser, '/users/@me/sessions');
    // It goes wrong in the end, and has been fetched all the same.
    const last = await start(twin);
    await approve(bea, last.userCode);
    await databaseRefuses('INSERT ON sessions');
    await poll(last.deviceCode);
    await databaseRefuses(null);
    await poll(last.deviceCode);
    const away = await start(twin);
    redisRefuses(/devicelogin:/);
    await start(twin);
    await poll(away.deviceCode);
    await lookup(nick, away.userCode);
    await approve(nick, away.userCode);
    await deny(nick, away.userCode);
    redisRefuses(null);
    // The answer is there, but the request can't be taken away.
    redisRefuses(/^DEL$/);
    await approve(nick, away.userCode);
    await poll(away.deviceCode);
    redisRefuses(null);
    await poll(away.deviceCode);
  },
};

const somethingWrong: Story = {
  name: 'another device: asking, with something wrong',
  more(world) {
    request(world, 'AAAA0000', secret('one'));
    request(world, 'BBBB0000', secret('two'));
    request(world, 'CCCC0000', secret('three'));
  },
  async tell({ post, town }) {
    const { nick } = town;
    await post(null, `${LOGIN}/start`, { deviceName: 'Pixel 9' }, { shaken: true, fresh: LIMITS });
    await post(null, `${LOGIN}/poll`, { deviceCode: secret('one') }, { shaken: true, fresh: LIMITS });
    await post(nick, `${LOGIN}/lookup`, { userCode: 'AAAA-0000' }, { shaken: true, fresh: LIMITS });
    await post(nick, `${LOGIN}/approve`, { userCode: 'BBBB-0000' }, { shaken: true, fresh: LIMITS });
    await post(nick, `${LOGIN}/deny`, { userCode: 'CCCC-0000' }, { shaken: true, fresh: LIMITS });
  },
};

const tooOften: Story = {
  name: 'another device: asking too often',
  more(world) {
    // Many devices may ask from behind one address.
    world.redis.push(['SET', 'zekktris:ratelimit:devicelogin-poll-ip:203.0.113.9', '598', 'PX', '600000']);
  },
  async tell({ post, town }) {
    const { nick, nora } = town;
    for (let n = 0; n < 12; n++) await post(null, `${LOGIN}/start`, {}, { headers: { 'x-forwarded-for': `2001:db8:0:9::${n}` } });
    await post(null, `${LOGIN}/start`, {}, { headers: { 'x-forwarded-for': '2001:db8:0:a::' } });
    for (let n = 0; n < 22; n++) await post(nick, `${LOGIN}/lookup`, { userCode: 'AAAA-0000' });
    // Yes and no count together.
    for (let n = 0; n < 22; n++) await post(nick, `${LOGIN}/${n % 2 ? 'approve' : 'deny'}`, { userCode: 'AAAA-0000' });
    await post(nora, `${LOGIN}/approve`, { userCode: 'AAAA-0000' });
    for (let n = 0; n < 4; n++) await post(null, `${LOGIN}/poll`, { deviceCode: secret('unknown') }, { headers: { 'x-forwarded-for': '203.0.113.9' } });
  },
};

export default [byCode, wrongCodes, whoAsks, answers, somethingWrong, tooOften] satisfies Story[];
