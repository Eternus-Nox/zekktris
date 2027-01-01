/** What people get by mail, and where its link leads. */
import { change, device, from, leftBehind, passwords, PASSWORD, secondFactor, type Device } from '../browser';
import type { Row } from '../side';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const withMail = { SMTP_FROM: 'zekktris@example.test' };
const newPassword = 'a new one, and a long one';
const FORGOT = '/auth/forgot-password';
const RESET = '/auth/reset-password';
const LIMITS = ['forgot-ip', 'forgot-email', 'reset-ip'];
const firstAdmin = 'reset.admin@example.test';

const NOT_CONFIRMED = { email_verified: false, email_proven_at: null };

let refused: Person;
const devices = new WeakMap<World, Device[]>();

/** Whatever somebody can have set up before they forget their password, and that
 *  somebody else could have who has signed up with their address. */
export function setUp(world: World, { family, stan }: Town, who: Person): void {
  const own = (table: string, more: Row = {}) => {
    const id = world.id();
    world.add(table, { id, user_id: who.id, ...more });
    return id;
  };
  for (const device_name of ['phone', null]) own('webauthn_credentials', { credential_id: `c${world.id()}`, public_key: 'k', device_name });
  secondFactor(world, who, { totp_last_step: 59_000_000 }, 'ABCD-EFGH-IJKL-MNOP');
  for (const table of ['password_resets', 'email_verifications', 'email_change_requests']) {
    for (const used_at of [null, world.at(-HOUR)]) own(table, { token_hash: `t${world.id()}`, expires_at: world.at(HOUR), used_at, ...(table === 'email_change_requests' && { new_email: `${world.id()}@example.test` }) });
  }
  // One that is found by its token, one that is told, and one of neither kind.
  for (const [n, more] of [{ bot_token_hash: `h${world.id()}` }, { bot_event_url: 'https://bots.example.test/201/', bot_event_secret: 'zkbsec_1' }, {}].entries()) {
    const name = `${who.name}_bot${n}`;
    world.person(name, { email: `bot-${name}.${world.number}@bots.zekktris.local`, is_bot: true, bot_owner_id: who.id, ...more });
  }
  const link = (parent: Person, child: Person, status: string, initiated_by = 'parent') =>
    world.add('parent_child_links', { parent_id: parent.id, child_id: child.id, status, initiated_by, created_at: world.at(-HOUR) });
  link(family.gus, who, 'pending');
  link(stan, who, 'pending', 'child');
  link(who, world.person(`${who.name}_wants`, { date_of_birth: '2012-01-01' }), 'pending');
  link(who, world.person(`${who.name}_has`, { date_of_birth: '2012-01-01' }), 'active');
  for (const status of ['pending', 'approved']) world.add('child_requests', { id: world.id(), child_id: who.id, type: 'friend', target_user_id: stan.id, status, created_at: world.at(-HOUR) });
  const one = device(world, who);
  leftBehind(world, one);
  devices.get(world)?.push(one, device(world, who));
}

const forgotten: Story = {
  name: 'mails: a forgotten password',
  settings: { ...withMail, BOOTSTRAP_ADMIN_EMAIL: firstAdmin },
  more(world, town) {
    const { nick, nora, otto, kid, mona, ban, bea, family } = town;
    // The mail server doesn't take anything for them.
    refused = world.person('rita', { email: `550.rita.${world.number}@example.test` });
    passwords(world);
    devices.set(world, []);
    change(world, nick, { email_proven_at: world.at(-HOUR) });
    change(world, nora, NOT_CONFIRMED);
    // From when the server couldn't send mails.
    change(world, otto, { email_verified: true, email_proven_at: null });
    for (const who of [kid, family.alone, mona]) change(world, who, NOT_CONFIRMED);
    for (const who of [nick, nora, otto, kid, family.alone]) setUp(world, town, who);
    // Has begun with a second factor, and not finished.
    secondFactor(world, mona, { totp_enabled: false });
    change(world, bea, { banned_at: world.at(-2 * HOUR), banned_until: world.at(-1000) });
    change(world, ban, { banned_at: world.at(-2 * HOUR), banned_until: world.at(HOUR) });
    world.person('first', { email: firstAdmin, ...NOT_CONFIRMED });
    world.person('phil', { email: `phil.${world.number}@deleted.invalid` });
  },
  async tell({ get, post, atOnce, again, change: store, mailed, world, town }) {
    const { nick, nora, otto, kid, mona, bea, ban, dan, bob, family } = town;
    const forget = (email: string) => {
      again(...LIMITS);
      return post(null, FORGOT, { email });
    };
    const reset = (token: string, password = newPassword) => {
      again('reset-ip');
      return post(null, RESET, { token, newPassword: password });
    };
    for (const who of [nick, nora, otto, kid, family.alone, mona, bea, ban, dan, bob, refused, { email: 'nobody@example.test' } as Person, { email: `phil.${world.number}@deleted.invalid` } as Person]) await forget(who.email);
    for (const who of [nick, nora, otto, kid, family.alone, mona, bea]) {
      const token = mailed(who.email);
      for (const password of ['1234567', 'x'.repeat(201)]) await reset(token, password);
      await reset(token);
      await reset(token, 'another one, by somebody else');
      again('login-ip');
      for (const password of [PASSWORD, newPassword]) await post(null, '/auth/login', { email: who.email, password });
    }
    // Nobody is signed in any more, wherever that was.
    for (const one of devices.get(world)!) {
      await get(one, '/users/@me');
      await post(null, '/auth/refresh', undefined, from(one));
    }
    // Once more: it is theirs now.
    await forget(nora.email);
    const first = mailed(nora.email);
    await forget(` ${nora.email.toUpperCase()}\n`);
    await reset(mailed(nora.email));
    await reset(first);
    await forget(nora.email);
    again('reset-ip');
    await atOnce(2, null, 'POST', RESET, { token: mailed(nora.email), newPassword });
    await forget(nora.email);
    await store(`UPDATE password_resets SET expires_at = '2026-01-01' WHERE user_id = ${nora.id}`);
    await reset(mailed(nora.email));
    for (const token of ['', 'x', 'x'.repeat(200), 'x'.repeat(201)]) await reset(token);

    // The first admin of a server.
    await store('UPDATE users SET is_admin = false');
    await forget(firstAdmin);
    await reset(mailed(firstAdmin));

    again(...LIMITS);
    for (let n = 0; n < 5; n++) await post(null, FORGOT, { email: n ? nick.email : 'nobody@example.test' });
    again(...LIMITS);
    for (let n = 0; n < 5; n++) await post(null, FORGOT, { email: nick.email }, { headers: { 'x-forwarded-for': `198.51.100.${n}` } });
    await post(null, FORGOT, { email: nick.email }, { shaken: true, fresh: LIMITS });
    await post(null, RESET, { token: 'x', newPassword }, { shaken: true, fresh: LIMITS });
    again(...LIMITS);
    for (let n = 0; n < 52; n++) await post(null, RESET, { token: 'x', newPassword });
  },
};

const cannotSend: Story = {
  name: 'mails: where none can be sent',
  more: passwords,
  async tell({ post, again, town: { nick } }) {
    again(...LIMITS);
    for (let n = 0; n < 5; n++) await post(null, FORGOT, { email: n % 2 ? nick.email : 'nobody@example.test' });
    for (let n = 0; n < 12; n++) await post(nick, '/users/@me/email/change-request', { newEmail: 'x@example.test', currentPassword: n % 2 ? PASSWORD : 'wrong' });
  },
};

// ── Another address ─────────────────────────────────────────────────────

const ASK = '/users/@me/email/change-request';
const CONFIRM = '/auth/confirm-email-change';

const asker = ({ post, again }: Twin) => (who: Person | null, newEmail: string, more = {}) => {
  again('step-up-verify');
  return post(who, ASK, { newEmail, currentPassword: PASSWORD, ...more });
};
const confirmer = ({ post, again }: Twin) => (token: string, who: Person | null = null) => {
  again('confirm-email-change-ip');
  return post(who, CONFIRM, { token });
};

const moving: Story = {
  name: 'mails: another address',
  settings: withMail,
  more(world, { nick, nora, family }) {
    passwords(world);
    change(world, nick, { email_proven_at: world.at(-HOUR) });
    change(world, nora, NOT_CONFIRMED);
    // Children have asked them, by the address they had.
    for (const [parent, status, initiated_by, child] of [
      [nick, 'pending', 'child', family.alone], [nick, 'pending', 'parent', family.kim], [nick, 'active', 'child', family.unsaid], [nora, 'pending', 'child', family.young],
    ] as const) world.add('parent_child_links', { parent_id: parent.id, child_id: child.id, status, initiated_by, created_at: world.at(-HOUR) });
    for (const who of [nick, nora]) {
      for (const table of ['password_resets', 'email_verifications', 'email_change_requests']) {
        for (const used_at of [null, world.at(-HOUR)]) {
          const id = world.id();
          world.add(table, { id, user_id: who.id, token_hash: `t${id}`, expires_at: world.at(HOUR), used_at, ...(table === 'email_change_requests' && { new_email: `${id}@example.test` }) });
        }
      }
    }
  },
  async tell(twin) {
    const { get, post, again, change: store, mailed, world, town } = twin;
    const [ask, confirm] = [asker(twin), confirmer(twin)];
    const { nick, nora, otto, bea, dan, lena, kid, stan } = town;
    const other = (who: Person) => `new.${who.name}.${world.number}@example.test`;
    for (const who of [...town.everyone, null]) await ask(who, other(who ?? nick));
    for (const who of [nick, nora, bea, kid, stan]) {
      const token = mailed(other(who));
      await confirm(token, who === nora ? bea : null);
      await confirm(token);
      await get(who, '/users/@me');
    }
    for (const child of [town.family.alone, town.family.young]) await get(child, '/family/me');
    // It is theirs, or no address at all, or somebody else's.
    for (const newEmail of [other(nick), ` ${other(nick).toUpperCase()} `, 'x@deleted.invalid', 'x@a.localhost', 'bot-1@bots.zekktris.local', 'x', '', otto.email, dan.email, lena.email]) await ask(nick, newEmail);
    for (const more of [{ currentPassword: 'wrong' }, { currentPassword: '' }, { currentPassword: 'x'.repeat(200) }, { currentPassword: 'x'.repeat(201) }]) await ask(nick, 'y@example.test', more);

    // Only the last one that was asked for, and none once that was somebody else's.
    const [one, two] = [`one.${world.number}@example.test`, `two.${world.number}@example.test`];
    await ask(otto, one);
    const first = mailed(one);
    await ask(otto, two);
    await confirm(first);
    const second = mailed(two);
    await ask(otto, town.timo.email);
    await confirm(second);
    // It becomes somebody else's before they open the mail.
    await ask(otto, one);
    await store(`UPDATE users SET email = '${one}' WHERE id = ${bea.id}`);
    await confirm(mailed(one));
    await store(`UPDATE users SET email = 'was.${one}' WHERE id = ${bea.id}`);
    await store(`UPDATE email_change_requests SET expires_at = '2026-01-01' WHERE user_id = ${otto.id}`);
    await confirm(mailed(one));
    // The mail server doesn't want it.
    await ask(otto, `550.${world.number}@example.test`);
    for (const token of ['x'.repeat(7), 'x'.repeat(8), 'x'.repeat(200), 'x'.repeat(201)]) await confirm(token);

    await post(otto, ASK, { newEmail: 'z@example.test', currentPassword: 'wrong' }, { shaken: true, fresh: ['step-up-verify'] });
    again('step-up-verify');
    for (let n = 0; n < 12; n++) await post(otto, ASK, { newEmail: 'z@example.test', currentPassword: 'wrong' });
    await post(null, CONFIRM, { token: 'x'.repeat(8) }, { shaken: true, fresh: ['confirm-email-change-ip'] });
    again('confirm-email-change-ip');
    for (let n = 0; n < 52; n++) await post(null, CONFIRM, { token: 'x'.repeat(8) });
  },
};

export default [forgotten, cannotSend, moving] satisfies Story[];
