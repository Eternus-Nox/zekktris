/** Whoever wants an account, on servers of every kind, and until its address is
 *  confirmed. */
import { change, device, from, mail, PASSWORD, passwords, secondFactor, shown, signedIn, SECRET, type Device } from '../browser';
import type { Json } from '../json';
import type { Answer } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';
import { NAMES } from './small-changes-of-people';

const HOUR = 3_600_000;
const REGISTER = '/auth/register';
const VERIFY = '/auth/verify-email';
const RESEND = '/auth/resend-verification';
const MOVE = '/auth/change-unverified-email';
const LIMIT = 'register-ip';
const withMail = { SMTP_FROM: 'zekktris@example.test' };
const firstAdmin = (world: World) => `first.${world.number}@example.test`;

type Body = { [key: string]: Json };

/** What a new one says of themselves. */
const about = (world: World, name: string) => ({
  email: `${name}.${world.number}@example.test`, username: `${name}_${world.number}`, displayName: name, password: 'long enough', dateOfBirth: '1990-01-02',
});

/** The device on which somebody has made their account. */
const onIt = (name: string, answer: Answer): Device => {
  const { user } = answer.json as { user: { id: string } };
  return signedIn({ name, id: user.id } as Person, answer);
};

const signUp = ({ post, again, world }: Twin) => (name: string, more: Body = {}, headers = {}) => {
  again(LIMIT);
  return post(null, REGISTER, { ...about(world, name), ...more }, { headers });
};

/** What somebody sees who has just come. */
async function looksAround({ get, patch, post }: Twin, who: Device): Promise<void> {
  for (const path of ['/users/@me', '/users/@me/sessions', '/users/@me/guilds', '/users/@me/achievements', '/family/me']) await get(who, path);
  await patch(who, '/users/@me/date-of-birth', { dateOfBirth: '1991-01-02' });
  await post(null, '/auth/refresh', undefined, from(who));
}

const everyone: Story = {
  name: 'signing up: where everybody may',
  settings: withMail,
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  async tell(twin) {
    const { get, post, patch, atOnce, again, change: store, mailed, world, town } = twin;
    const join = signUp(twin);
    const { nick, dan, stan } = town;
    for (const [word, severity] of [['weeds', 'blocked'], ['nettle', 'watch']] as const) await post(stan, '/admin/security/words', { word, severity });
    const zoe = onIt('zoe', await join('zoe'));
    await looksAround(twin, zoe);
    await get(null, '/auth/email-verification-required');
    await post(null, VERIFY, { token: mailed(`zoe.${world.number}@example.test`) });
    await post(nick, VERIFY, { token: mailed(`zoe.${world.number}@example.test`) });
    for (let n = 0; n < 2; n++) await post(zoe, VERIFY, { token: mailed(`zoe.${world.number}@example.test`) });
    await get(zoe, '/users/@me');

    for (const [n, displayName] of NAMES.entries()) await join(`name${n}`, { displayName });
    for (const [n, username] of ['a', 'ab', ' Mixed_Case.9 ', 'a..b', 'é', 'x'.repeat(32), 'x'.repeat(33), 'weeds', 'nettle', 'my.weeds', '', 5].entries()) await join(`username${n}`, { username });
    const { number } = world;
    for (const [n, email] of [
      ` ONE.${number}@Example.TEST\n`, `two.${number}@deleted.invalid`, `two.${number}@localhost`, `two.${number}@a.localhost`, `two.${number}@bots.zekktris.local`, `two.${number}@x.bots.zekktris.local`, `three.${number}@xbots.zekktris.local`,
      `four.${number}@zekktris.local`, `two.${number}@example.test.`, `two.${number}@example`, 'two', `${'x'.repeat(250)}@example.test`, `\u212Aim.${number}@example.test`, `550.five.${number}@example.test`, '', null,
    ].entries()) {
      await join(`email${n}`, { email });
    }
    for (const [n, dateOfBirth] of ['2012-01-01', '2009-06-01', '2020-01-01', '1899-12-31', '2001-02-29', 'x', 5].entries()) await join(`born${n}`, { dateOfBirth });
    for (const [n, password] of ['1234567', '12345678', ' '.repeat(8), '🌷'.repeat(7), 'x'.repeat(200), 'x'.repeat(201)].entries()) await join(`password${n}`, { password });
    for (const [n, code] of ['whatever', '', ' ', 'x'.repeat(65), 5].entries()) await join(`code${n}`, { code });
    // Somebody has the one, or the other, or both, or had them once.
    for (const more of [
      { email: mail(world, nick) }, { username: `nick_${number}` }, { email: mail(world, nick), username: `nick_${number}` }, { email: mail(world, nick), username: `zoe_${number}` }, { email: mail(world, dan) },
      { username: `dan_${number}` }, { email: `NICK.${number}@example.test`, username: `Nick_${number}` },
    ] as Body[]) await join('again', more);
    await join('email_lover');
    await join('other', { username: `email_lover_${number}` });
    again(LIMIT);
    await atOnce(3, null, 'POST', REGISTER, about(world, 'at_once'));

    // On a browser where somebody else is signed in, or has just signed out.
    const before = onIt('before', await join('before'));
    await join('beside', {}, from(before).headers);
    await join('after', {}, { ...from(before).headers, 'x-ended-session': before.session });
    await get(before, '/users/@me');
    await join('not_after', {}, { ...from(zoe).headers, 'x-ended-session': before.session });
    await join('agent', {}, { 'user-agent': 'x'.repeat(600), 'x-forwarded-for': '2001:DB8::1' });

    again(LIMIT);
    for (let n = 0; n < 7; n++) await post(null, REGISTER, about(world, `often${n}`), { headers: { 'x-forwarded-for': '198.51.100.7' } });
    for (let n = 0; n < 7; n++) await post(null, REGISTER, { ...about(world, `often${n}`), username: 'x' }, { headers: { 'x-forwarded-for': '198.51.100.8' } });
    await post(null, REGISTER, about(world, 'shaken'), { shaken: true, fresh: [LIMIT] });
    // The list of words is switched off.
    await patch(stan, '/admin/security/config', { wordFilterEnabled: false });
    await join('free', { username: `weeds.${number}`, displayName: 'nettle' });
    await patch(stan, '/admin/security/config', { wordFilterEnabled: true });
    await join('not_free', { username: `weeds.${number}.again` });
  },
};

const withoutMail: Story = {
  name: 'signing up: where no mail can be sent',
  settings: { BOOTSTRAP_ADMIN_EMAIL: 'First.Admin@example.test' },
  async tell(twin) {
    const { get, post, change: store, world, town } = twin;
    const join = signUp(twin);
    const first = { email: 'first.admin@example.test' };
    // There is an admin already.
    await looksAround(twin, onIt('late', await join('late', first)));
    await store(`UPDATE users SET email = 'was.first@example.test' WHERE email = '${first.email}'`);
    await store('UPDATE users SET is_admin = false');
    const other = onIt('other', await join('other'));
    await get(other, '/users/@me');
    const admin = onIt('first', await join('first', first));
    await looksAround(twin, admin);
    await store(`UPDATE users SET email = 'was.second@example.test' WHERE email = '${first.email}'`);
    await join('second', first);
    await get(null, '/auth/email-verification-required');
    await post(other, RESEND);
    await post(other, MOVE, { email: 'x@example.test', currentPassword: 'long enough' });
    await store('UPDATE users SET email_verified = false');
    await post(other, MOVE, { email: `moved.${world.number}@example.test`, currentPassword: 'long enough' });
    await post(town.nick, RESEND);
    await get(other, '/users/@me');
  },
};

const closed: Story = {
  name: 'signing up: where nobody can',
  settings: { ALLOW_REGISTRATION: 'closed', ...withMail },
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  async tell(twin) {
    const join = signUp(twin);
    await join('zoe');
    await join('zoe', { code: 'whatever' });
    await join('nick', { username: 'x' });
    await twin.post(twin.town.stan, '/admin/security/words', { word: 'weeds', severity: 'blocked' });
    await join('weeds', { displayName: 'weeds' });
  },
};

const invited: Story = {
  name: 'signing up: by invitation',
  settings: { ALLOW_REGISTRATION: 'invite-only', ...withMail },
  alone: 'each program looks at the list of words a few times a minute, unless it has changed it itself',
  more(world, { olga }) {
    for (const [code, more] of Object.entries({
      once: {}, thrice: { max_uses: 3 }, used: { uses: 1 }, over: { expires_at: world.at(-1000) }, soon: { expires_at: world.at(HOUR), max_uses: 9 }, theirs: { email: `theirs.${world.number}@example.test`, max_uses: 9 }, none: { max_uses: 0 },
    })) world.add('signup_codes', { code: `${code}-${world.number}`, issuer_id: olga.id, created_at: world.at(-HOUR), ...more });
  },
  async tell(twin) {
    const { post, again, atOnce, world, town } = twin;
    const join = signUp(twin);
    const code = (name: string) => ({ code: `${name}-${world.number}` });
    await post(town.stan, '/admin/security/words', { word: 'weeds', severity: 'blocked' });
    for (const [n, which] of ['once', 'once', 'thrice', 'used', 'over', 'soon', 'theirs', 'none', 'unknown'].entries()) await join(`one${n}`, code(which));
    await join('none');
    await join('theirs', code('theirs'));
    await join('spaces', { code: ` soon-${world.number}\n` });
    await join('large', { code: `SOON-${world.number}` });
    // It isn't used up by whoever gets no account.
    for (const more of [{ email: mail(world, town.nick) }, { username: `nick_${world.number}` }, { displayName: 'weeds' }, { username: 'weeds' }, { username: 'x' }] as Body[]) await join('two', { ...more, ...code('thrice') });
    again(LIMIT);
    await atOnce(3, null, 'POST', REGISTER, { ...about(world, 'three'), ...code('soon') });
    for (const name of ['second', 'third', 'too_late']) await join(name, code('thrice'));
    await post(null, REGISTER, { ...about(world, 'shaken'), ...code('soon') }, { shaken: true, fresh: [LIMIT] });
  },
};

const unconfirmed: Story = {
  name: 'signing up: an address that is not confirmed',
  settings: { ...withMail, BOOTSTRAP_ADMIN_EMAIL: 'admin@example.test' },
  more(world, { nick, nora, otto, bea, pete, kid, mona, dan, ban, bob, family }) {
    passwords(world);
    const not = { email_verified: false, email_proven_at: null };
    for (const who of [nick, otto, bea, pete, kid, dan, ban, bob]) change(world, who, not);
    change(world, nora, { email_verified: true, email_proven_at: null });
    change(world, mona, { email_verified: true, email_proven_at: world.at(-HOUR) });
    change(world, bea, { email: `bea.${world.number}@deleted.invalid` });
    secondFactor(world, otto);
    // Children have asked one of them.
    for (const [status, initiated_by, child] of [['pending', 'child', family.alone], ['pending', 'parent', family.kim], ['active', 'child', family.unsaid]] as const) {
      world.add('parent_child_links', { parent_id: nick.id, child_id: child.id, status, initiated_by, created_at: world.at(-HOUR) });
    }
    for (const table of ['password_resets', 'email_verifications', 'email_change_requests']) {
      for (const [n, used_at] of [null, world.at(-HOUR)].entries()) {
        const id = world.id();
        world.add(table, { id, user_id: nick.id, token_hash: `t${id}`, expires_at: world.at((n ? 1 : -1) * HOUR), used_at, ...(table === 'email_change_requests' && { new_email: `${id}@example.test` }) });
      }
    }
  },
  async tell({ get, post, again, atOnce, change: store, meanwhile, mailed, world, town }) {
    const { nick, nora, otto, bea, pete, kid, mona, dan, ban, bob, lena, stan, olga } = town;
    const address = (who: Person) => mail(world, who);
    for (const who of [nick, nora, otto, bea, pete, kid, mona, dan, ban, bob, lena, stan, olga]) await post(who, RESEND);
    await post(null, RESEND);
    // With the link of the first mail or the last, once.
    for (const who of [nora, pete, kid]) {
      const first = mailed(address(who));
      await post(who, RESEND);
      const last = mailed(address(who));
      for (const token of [last, first, last]) await post(who, VERIFY, { token });
      // Whose it was isn't said of one that is used up.
      await post(nick, VERIFY, { token: last });
      await get(who, '/users/@me');
    }
    for (let n = 0; n < 3; n++) await post(nick, RESEND);
    again('resend-verification');
    for (const token of ['x', 'x'.repeat(512), 'x'.repeat(513), '']) await post(nick, VERIFY, { token });
    await post(pete, VERIFY, { token: mailed(address(nick)) });
    await store(`UPDATE email_verifications SET expires_at = '2026-01-01' WHERE user_id = ${nick.id}`);
    for (const who of [nick, pete]) await post(who, VERIFY, { token: mailed(address(nick)) });

    // Another address: what was mailed to the one before is worth nothing.
    await post(nick, RESEND);
    const old = mailed(address(nick));
    const move = (who: Person | null, email: string, more = {}) => {
      again('change-unverified-email', 'step-up-verify');
      return post(who, MOVE, { email, currentPassword: PASSWORD, ...more });
    };
    // It was confirmed once, and isn't any more.
    await store(`UPDATE users SET email_proven_at = '2026-01-01' WHERE id = ${nick.id}`);
    await move(nick, ` NICK.New.${world.number}@example.test `);
    await post(nick, VERIFY, { token: old });
    await get(nick, '/family/me');
    await move(nick, `nick.new.${world.number}@example.test`);
    for (const email of [address(pete), address(dan), 'x@deleted.invalid', 'x@a.localhost', 'x']) await move(nick, email);
    for (const more of [{ currentPassword: 'wrong' }, { currentPassword: '' }, { currentPassword: 'x'.repeat(1025) }, { code: '123456' }, { code: ' ' }, { code: 'x'.repeat(33) }]) await move(nick, 'y@example.test', more);
    await move(otto, `otto.new.${world.number}@example.test`);
    await move(otto, `otto.new.${world.number}@example.test`, { code: 'ABCD-EFGH-IJKL-MNOP' });
    await move(otto, `otto.new.${world.number}@example.test`, { code: await shown(SECRET) });
    // It has become this one while they were asked for the code: there is no old one to be told.
    const newer = `otto.newer.${world.number}@example.test`;
    const code = await shown(SECRET, 1);
    await meanwhile('UPDATE ON users', `NEW.email := '${newer}'; RETURN NEW`, () => move(otto, newer, { code }));
    for (const who of [nora, mona, dan, ban, lena, kid, null]) await move(who, `any.${world.number}@example.test`);
    // A placeholder gets no mail, a real one does.
    await move(bea, `550.bea.${world.number}@example.test`);
    await post(bea, RESEND);
    await move(bea, `bea.${world.number}@example.test`);
    await post(bea, MOVE, { email: 'z@example.test', currentPassword: PASSWORD }, { shaken: true, fresh: ['change-unverified-email', 'step-up-verify'] });
    again('change-unverified-email', 'step-up-verify');
    for (let n = 0; n < 7; n++) await post(bea, MOVE, { email: 'z@example.test', currentPassword: 'wrong' });
    again('change-unverified-email', 'step-up-verify');

    // The first admin of a server, once the address is confirmed.
    await store('UPDATE users SET is_admin = false');
    await move(nick, 'admin@example.test');
    await get(nick, '/users/@me');
    await atOnce(2, nick, 'POST', VERIFY, { token: mailed('admin@example.test') });
    await get(nick, '/users/@me');
    await post(nick, VERIFY, { token: 'x' }, { shaken: true, fresh: ['verify-email-ip'] });
    for (let n = 0; n < 52; n++) await post(n % 2 ? nick : null, VERIFY, { token: 'x' }, { headers: { 'x-forwarded-for': '198.51.100.9' } });
  },
};

export default [everyone, withoutMail, closed, invited, unconfirmed] satisfies Story[];
