/** A child asks somebody to watch over them, and knows only their address. */
import { change } from '../browser';
import type { Story, Twin } from '../twin';
import type { Person, Town, World } from '../world';

const HOUR = 3_600_000;
const INVITE = '/family/request-parent';
const settings = { SMTP_FROM: 'zekktris@example.test' };
const LIMITS = ['family-link', 'family-parent-invite-child'];

const children = new WeakMap<World, Person[]>();

function kinds(world: World, town: Town): void {
  const { nora, otto, ban, dan, olga, family } = town;
  for (const who of [family.gina, family.gus, olga, ban, dan]) change(world, who, { email_proven_at: world.at(-HOUR) });
  // Somebody may have signed up with an address that isn't theirs.
  change(world, nora, { email_verified: true, email_proven_at: null });
  change(world, otto, { email_verified: false, email_proven_at: null, banned_at: world.at(-2 * HOUR), banned_until: world.at(-1000) });
  change(world, ban, { banned_at: world.at(-2 * HOUR), banned_until: world.at(HOUR) });
  change(world, family.young, { display_name: ' ', email: `Young.${world.number}@Example.test` });
  const some = Array.from({ length: 9 }, (_, n) => world.person(`child${n}`, { date_of_birth: '2012-01-01', display_name: n ? `Child <${n}> & "co"` : 'https://example.org/free' }));
  children.set(world, some);
  const link = (parent: Person, child: Person, status: string, initiated_by = 'parent', more = {}) =>
    world.add('parent_child_links', { parent_id: parent.id, child_id: child.id, status, initiated_by, created_at: world.at(-HOUR), ...more });
  link(olga, some[0]!, 'revoked', 'parent', { accepted_at: world.at(-HOUR), revoked_at: world.at(-HOUR) });
  link(olga, some[1]!, 'pending');
  link(some[2]!, olga, 'pending');
  link(some[3]!, olga, 'revoked');
}

const inviter = ({ post, again }: Twin) => (who: Person | null, email: string) => {
  again(...LIMITS);
  return post(who, INVITE, { email });
};

const inviting: Story = {
  name: 'family: a child invites a guardian',
  settings,
  more: kinds,
  async tell(twin) {
    const { get, post, again, change: store, mailed, world, town } = twin;
    const { nora, otto, ban, dan, bob, olga, kid, nick, family } = town;
    const { alone, young, tiny, gina, gus } = family;
    const some = children.get(world)!;
    const invite = inviter(twin);
    const n = world.number;
    for (const who of [...town.everyone, ...Object.values(family), some[0]!, null]) {
      await invite(who, `who.knows.${n}@example.test`);
      await get(who, '/family/me');
    }
    for (const child of [alone, young, some[0]!, some[1]!, some[2]!, some[3]!]) {
      for (const who of [gina, gus, olga, nora, otto, ban, dan, child]) await invite(child, who.email);
      await get(child, '/family/me');
    }
    // One that is new to the server, one it can't reach, and what is no address of anybody.
    for (const email of [`Fresh.${n}@Example.test`, `550.fresh.${n}@example.test`, `young.${n}@example.test`, 'x@deleted.invalid', `bot-${bob.id}@bots.zekktris.local`, 'x', '']) await invite(young, email);
    for (const who of [gina, gus, olga, nora, otto]) await get(who, '/family/me');

    // As many as a guardian can have children, and no more; the mails go once a day.
    for (const child of some) await invite(child, gus.email);
    await get(gus, '/family/me');
    await store('DELETE FROM parent_child_links');
    for (const child of some) await invite(child, gina.email);
    again('family-parent-invite-request', 'family-parent-invite-mail');
    for (const child of some.slice(0, 2)) for (const email of [nora.email, `later.${n}@example.test`]) await invite(child, email);

    // Whoever has the address confirms it, and then there is somebody to ask.
    await post(nora, '/auth/verify-email', { token: mailed(nora.email) });
    await invite(some[4]!, nora.email);
    await get(nora, '/family/me');
    await post(nora, `/family/child-requests/${some[4]!.id}/accept`);
    for (const who of [some[4]!, nora]) await get(who, '/family/me');
    await invite(some[4]!, gina.email);

    again(...LIMITS);
    for (let i = 0; i < 5; i++) await post(some[5]!, INVITE, { email: `any.${i}.${n}@example.test` });
    again(...LIMITS);
    for (let i = 0; i < 22; i++) await post(nick, INVITE, { email: `any.${n}@example.test` });
    await post(some[6]!, INVITE, { email: `shaken.${n}@example.test` }, { shaken: true, fresh: LIMITS });
    for (const who of [kid, tiny]) await invite(who, olga.email);
  },
};

const withoutMail: Story = {
  name: 'family: a child invites a guardian where no mail can be sent',
  more: kinds,
  async tell(twin) {
    const { get, world, town } = twin;
    const invite = inviter(twin);
    for (const who of [...town.everyone, ...Object.values(town.family), children.get(world)![0]!]) await invite(who, town.olga.email);
    await invite(town.family.alone, town.family.alone.email);
    await get(town.olga, '/family/me');
  },
};

export default [inviting, withoutMail] satisfies Story[];
