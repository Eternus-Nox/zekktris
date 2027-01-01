/** What the staff changes about somebody's account, and how they delete it. */
import { change, device, from, leftBehind, passwords, PASSWORD, type Device } from '../browser';
import type { Json } from '../json';
import type { Story, Twin } from '../twin';
import type { Person, World } from '../world';
import { setUp } from './mails';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const withMail = { SMTP_FROM: 'zekktris@example.test' };
const about = ({ id }: { id: string }, more = ''): string => `/admin/users/${id}${more}`;
const nobody = { id: '123456789012345678' };
/** What nobody means to send. */
const NOTHING: Array<Json | undefined> = [undefined, null, [], {}];

/** The mail server takes nothing for them. */
const refused = new WeakMap<World, Person>();
const devices = new WeakMap<World, Record<string, Device>>();

function prepared(world: World, people: Person[]): void {
  passwords(world);
  refused.set(world, world.person('rita', { email: `550.rita.${world.number}@example.test` }));
  const theirs = people.map((who) => [who.name, device(world, who)] as const);
  for (const [, one] of theirs) leftBehind(world, one);
  devices.set(world, Object.fromEntries(theirs));
}

const signIn = ({ post }: Twin, email: string, password = PASSWORD) => post(null, '/auth/login', { email, password });

const names: Story = {
  name: 'staff: another name, and another birthday',
  more(world, town) {
    change(world, town.bea, { username_changed_at: world.at(-DAY) });
    world.person('taken', { deleted_at: world.at(-HOUR) });
    passwords(world);
  },
  async tell(twin) {
    const { get, patch, databaseRefuses, world, town } = twin;
    const { stan, moda, nick, nora, bea, kid, dan, ban, bob, otto, family } = town;
    const mine = (name: string) => `${name}_${world.number}`;
    const name = (whom: { id: string }, username: Json, options = {}) => patch(stan, about(whom, '/username'), { username }, options);
    for (const body of NOTHING) await patch(stan, about(nick, '/username'), body);
    for (const text of ['ab', 'abc', 'x'.repeat(32), 'x'.repeat(33), 'ÜBER', 'with space', '.dots.', '_', '', '  ', 'nö', '🌷🌷', null, 7, 'a\u0000bc']) await name(nick, text);
    for (const text of [mine('nora'), ` ${mine('NORA').toUpperCase()} `, mine('taken'), mine('nick'), ` ${mine('nick').toUpperCase()}`, mine('nicki'), mine('nicki')]) await name(nick, text);
    // Whoever has just taken another name can be given one all the same.
    for (const [n, whom] of [bea, bob, ban, kid, stan, moda, dan, nobody].entries()) await name(whom, `${mine('given')}_${n}`, { shaken: n === 0 });
    await get(bea, '/users/@me/username-change-eligibility');
    await signIn(twin, bea.email);

    const born = (whom: { id: string }, dateOfBirth: Json, options = {}) => patch(stan, about(whom, '/date-of-birth'), { dateOfBirth }, options);
    for (const body of NOTHING) await patch(stan, about(nick, '/date-of-birth'), body);
    const year = new Date(world.now).getUTCFullYear();
    for (const day of ['1990-02-29', '1990-02-28', `${year - 5}-01-01`, `${year + 1}-01-01`, '1899-12-31', '', '1990-1-1', null, 7, `${year - 14}-01-01`]) await born(nick, day);
    // Whoever is no child any more, and who is one again.
    for (const whom of [kid, family.kim, family.grown, family.unsaid]) for (const day of ['1980-05-06', `${year - 15}-03-04`]) await born(whom, day);
    for (const whom of [stan, ban, bob, dan, nobody]) await born(whom, '1970-01-01');
    await get(stan, about(nick));
    await patch(nick, '/users/@me/date-of-birth', { dateOfBirth: '1991-01-01' });

    await databaseRefuses('INSERT ON security_events');
    await name(nora, mine('nora_too'));
    await born(nora, '1980-01-01');
    await databaseRefuses('UPDATE ON users', '53100');
    await name(otto, mine('otto_too'));
    await born(otto, '1980-01-01');
    await databaseRefuses(null);
  },
};

const addresses: Story = {
  name: 'staff: another address, and a new password',
  settings: withMail,
  more(world, town) {
    const { nick, nora, otto, bea, timo } = town;
    prepared(world, [nick, nora, otto, bea, timo]);
    for (const who of [nick, nora, otto]) setUp(world, town, who);
    for (const who of [nora, bea]) change(world, who, { email_verified: false, email_proven_at: null });
  },
  async tell(twin) {
    const { get, patch, post, mailed, databaseRefuses, redisRefuses, world, town } = twin;
    const { stan, moda, nick, nora, otto, bea, timo, kid, dan, ban, bob, family } = town;
    const at = devices.get(world)!;
    const rita = refused.get(world)!;
    const move = (whom: { id: string }, email: Json, options = {}) => patch(stan, about(whom, '/email'), { email }, options);
    const moved = (who: Person) => `moved.${who.name}.${world.number}@example.test`;
    for (const body of NOTHING) await patch(stan, about(nick, '/email'), body);
    for (const text of ['', 'x', 'a@b', 'a@b.invalid', 'a@localhost', 'a@bots.zekktris.local', 'a@deleted.invalid', `${'x'.repeat(250)}@example.test`, null, 7, nora.email, ` ${nora.email.toUpperCase()} `, nick.email, nick.email.toUpperCase()]) await move(nick, text);
    await move(nick, ` ${moved(nick).toUpperCase()} `);
    await get(stan, about(nick));
    // They stay signed in, and sign in with the new one.
    await get(at.nick!, '/users/@me/sessions');
    for (const address of [nick.email, moved(nick)]) await signIn(twin, address);
    await move(nora, moved(nora), { shaken: true });
    // Children had asked the old one.
    for (const [whom, options] of [[family.gina, {}], [family.gil, {}], [stan, {}], [ban, {}], [bob, {}], [rita, {}], [dan, {}], [nobody, {}]] as const) await move(whom, moved({ ...stan, name: whom.id }), options);
    for (const child of [family.alone, family.almost]) await get(child, '/family/me');
    await databaseRefuses('INSERT ON security_events');
    await move(bea, moved(bea));
    await databaseRefuses('UPDATE ON users', '53100');
    await move(timo, moved(timo));
    await databaseRefuses(null);

    // A link to a new password goes to the owner only.
    const link = (whom: { id: string }, options = {}) => post(stan, about(whom, '/password-reset'), undefined, options);
    await link(otto);
    for (const path of ['/users/@me/sessions', '/users/@me/push-subscriptions']) await get(at.otto!, path);
    await post(null, '/auth/refresh', undefined, from(at.otto!));
    await signIn(twin, otto.email);
    const newPassword = 'a new one, and a long one';
    await post(null, '/auth/reset-password', { token: mailed(otto.email), newPassword });
    await signIn(twin, otto.email, newPassword);
    for (const whom of [nick, kid, moda, ban, bob, dan, nobody]) await link(whom, { shaken: whom === nick });
    await link(rita);
    await get(rita, '/users/@me/sessions');
    await databaseRefuses('INSERT ON security_events');
    redisRefuses(/quicklogin|revoked/);
    await link(bea);
    redisRefuses(null);
    await databaseRefuses('INSERT ON password_resets', '53100');
    await link(timo);
    await databaseRefuses('UPDATE ON sessions', '53100');
    await link(timo);
    await databaseRefuses(null);
    await get(at.timo!, '/users/@me/sessions');
    await link(stan);
    await get(stan, '/admin/users');
  },
};

const noMail: Story = {
  name: 'staff: where no mail is sent',
  more: (world, town) => prepared(world, [town.nick, town.nora]),
  async tell({ get, patch, post, world, town }) {
    const { stan, nick, nora, dan } = town;
    for (const whom of [nick, dan, nobody]) await post(stan, about(whom, '/password-reset'), {});
    await get(devices.get(world)!.nick!, '/users/@me/sessions');
    for (const whom of [nora, dan, nobody]) await patch(stan, about(whom, '/email'), { email: `moved.${world.number}@example.test` });
    await get(stan, about(nora));
  },
};

const perks: Story = {
  name: 'staff: perks',
  more(world, { nick, kid }) {
    world.add('subscriptions', { user_id: nick.id, tier: 'scout', source: 'stripe', expires_at: world.at(-1), updated_at: world.at(-DAY) });
    world.add('subscriptions', { user_id: kid.id, tier: 'legend', source: 'stripe', gifted_by: nick.id, updated_at: world.at(-DAY) });
  },
  async tell({ get, post, delete: remove, databaseRefuses, town }) {
    const { stan, moda, nick, nora, kid, pam, olga, dan, ban, bob, otto } = town;
    const give = (whom: { id: string }, tier: Json, duration: Json, options = {}) => post(stan, about(whom, '/subscription'), { tier, duration }, options);
    for (const body of NOTHING) await post(stan, about(nick, '/subscription'), body);
    for (const [tier, duration] of [['none', '1m'], ['scout', 'perm'], ['gold', '1y'], [null, null], ['scout', null], [undefined!, '1m'], ['Scout', '1m']] as const) await give(nick, tier, duration);
    for (const [tier, duration] of [['scout', '1m'], ['guardian', '3m'], ['legend', '6m'], ['scout', 'forever'], ['legend', '1m']] as const) {
      for (const whom of [nick, nora]) await give(whom, tier, duration, { shaken: duration === '3m' });
      await get(nick, '/users/@me');
    }
    for (const whom of [kid, pam, olga, stan, moda, ban, bob, dan, nobody]) await give(whom, 'guardian', 'forever');
    for (const whom of [nick, nick, kid, pam, stan, bob, dan, nobody]) await remove(stan, about(whom, '/subscription'), undefined, { shaken: whom === kid });
    for (const who of [nick, kid]) await get(who, '/users/@me');
    await databaseRefuses('INSERT ON security_events');
    await give(otto, 'scout', 'forever');
    await remove(stan, about(otto, '/subscription'));
    await databaseRefuses('INSERT OR UPDATE OR DELETE ON subscriptions', '53100');
    await give(otto, 'scout', 'forever');
    await remove(stan, about(nora, '/subscription'));
    await databaseRefuses(null);
  },
};

const deleting: Story = {
  name: 'staff: an account is deleted',
  more(world, town) {
    const { nick, nora, kid, bea, otto, moda } = town;
    prepared(world, [nick, nora, moda]);
    setUp(world, town, nick);
    // Has closed one of theirs, and has another.
    world.guild('Closed', nick, { deleted_at: world.at(-HOUR) });
    world.guild('Open', nora);
    for (const [n, who] of [nick, kid, bea, otto].entries()) world.add('staff_notes', { id: world.id(), user_id: who.id, author_id: nick.id, body: `note ${n}`, created_at: world.at(-HOUR) });
    change(world, bea, { is_moderator: true });
  },
  async tell(twin) {
    const { get, delete: remove, databaseRefuses, meanwhile, world, town } = twin;
    const { stan, moda, nick, nora, kid, bea, otto, olga, dan, ban, bob } = town;
    const at = devices.get(world)!;
    for (const whom of [stan, nora, olga, nobody]) await remove(stan, about(whom));
    await remove(stan, about(nick));
    await get(at.nick!, '/users/@me');
    await signIn(twin, nick.email);
    for (const what of ['', '/contacts', '/dm-peers', '/notes']) await get(stan, about(nick, what));
    await get(nora, `/channels/${town.dms.open}/messages`);
    // What is left of somebody can be deleted once more.
    for (const whom of [nick, dan, bob, ban]) await remove(stan, about(whom), undefined, { shaken: whom === bob });
    await remove(stan, about(moda));
    await get(at.moda!, '/admin/users');
    await databaseRefuses('INSERT ON security_events');
    await remove(stan, about(bea));
    await databaseRefuses('UPDATE ON users', '53100');
    await remove(stan, about(otto));
    await databaseRefuses(null);
    // With a server that somebody gives them meanwhile, they can't go yet.
    await meanwhile('DELETE ON guild_members', `INSERT INTO guilds (id, name, owner_id) VALUES (${world.id()}, 'New', OLD.user_id) ON CONFLICT DO NOTHING; RETURN OLD`, () => remove(stan, about(kid)));
    await get(stan, about(kid));
    await remove(stan, about(kid));
    for (const who of [stan, nora]) await get(who, '/users/@me');
  },
};

export default [names, addresses, noMail, perks, deleting] satisfies Story[];
