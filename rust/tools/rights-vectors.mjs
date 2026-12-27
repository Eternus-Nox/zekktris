// What Node lets people do in made-up servers and their channels, for the tests
// of crates/zk-app/src/rights.rs. Some of the servers are damaged: roles and
// parents that aren't there, threads in a circle.
//
// DATABASE_URL has to name an empty database of the current version, and a user
// who may switch foreign keys off. From apps/api:
//   node --import @zekktris/tsconfig/run ../../rust/tools/rights-vectors.mjs ../../rust/crates/zk-app/tests/vectors/rights.json
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

const api = new URL('../../apps/api/', import.meta.url);
const require = createRequire(new URL('package.json', api));
const { default: postgres } = await import(pathToFileURL(require.resolve('postgres')).href);
const { assertCanManageMember, assertCanManageRole, computeMemberChannelPermissions, computeMemberGuildChannelAccess, computeMemberGuildPermissions, ensureMember, listViewableGuildChannelIds, PARTICIPATION_PERMISSIONS } = await import(new URL('src/services/permissions.ts', api).href);
const { computeOverrideGrantPermissions } = await import(new URL('src/services/channels.ts', api).href);
const { Permissions } = await import(new URL('../../packages/shared/src/permissions.ts', api).href);

// The same worlds every time.
let seed = 7;
const random = () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
};
const chance = (p) => random() < p;
const pick = (from) => from[Math.floor(random() * from.length)];
// Where the roles are, from a source of its own: that came later, and the
// servers stay as they were.
let height = 11;
const position = (from, to) => {
  height = (height * 1_103_515_245 + 12_345) % 2 ** 31;
  return String(from + Math.floor((height / 2 ** 31) * (to - from + 1)));
};
// So has who can take a role without being given it.
let taken = 13;
const now = (p) => {
  taken = (taken * 1_103_515_245 + 12_345) % 2 ** 31;
  return taken / 2 ** 31 < p;
};
const some = (from, p) => from.filter(() => chance(p));

let last = 1000n;
const id = () => String(++last);
/** Mostly the bits that decide something. */
const bits = (p) => {
  let all = 0n;
  for (let b = 1n; b < 34n; b++) if (chance(b < 3n ? p : p / 3)) all |= 1n << b;
  return chance(0.03) ? all | 1n : all;
};

const rows = { guilds: [], roles: [], guild_members: [], member_roles: [], channels: [], permission_overrides: [], reaction_roles: [], dm_recipients: [] };
const gone = '2026-01-01T00:00:00Z';
const people = Array.from({ length: 5 }, id);
const asked = [];
/** Of a damaged server Node's ways to work it out say different things. */
const sound = [];

for (let world = 0; world < 40; world++) {
  const damaged = world % 4 === 3;
  const guild = id();
  if (!(damaged && chance(0.1))) rows.guilds.push({ id: guild, name: 'g', owner_id: pick(people), deleted_at: chance(0.1) ? gone : null });
  const roles = Array.from({ length: 4 }, id);
  for (const role of [guild, ...roles]) {
    if (!(damaged && chance(0.2))) rows.roles.push({ id: role, guild_id: guild, name: 'r', permissions: String(bits(role === guild ? 0.5 : 0.25)), position: role === guild ? position(0, 1) : position(1, 4) });
  }
  for (const user of people) {
    if (chance(0.85)) rows.guild_members.push({ guild_id: guild, user_id: user });
    if (chance(0.85)) for (const role of some(roles, 0.4)) rows.member_roles.push({ guild_id: guild, user_id: user, role_id: role });
  }
  const harmless = new Set(roles.filter(() => now(0.6)));
  const harm = (whose, bits) => String(harmless.has(whose) ? BigInt(bits) & PARTICIPATION_PERMISSIONS : bits);
  for (const role of rows.roles.filter((r) => roles.includes(r.id))) {
    role.permissions = harm(role.id, role.permissions);
    role.self_assignable = now(0.25);
    if (now(0.5)) rows.reaction_roles.push({ message_id: role.id, emoji: '👍', guild_id: guild, channel_id: guild, role_id: role.id });
  }
  const channels = [];
  const channel = (type, parent) => {
    const row = { id: id(), type, guild_id: guild, parent_id: parent, deleted_at: chance(0.12) ? gone : null };
    channels.push(row);
    return row.id;
  };
  const categories = [channel('guild_category', null), channel('guild_category', null)];
  const places = Array.from({ length: 4 }, () => channel(pick(['guild_text', 'guild_voice', 'guild_stage', 'guild_forum']), chance(0.7) ? pick(categories) : damaged && chance(0.3) ? id() : null));
  const threads = Array.from({ length: 2 }, () => channel('public_thread', damaged && chance(0.4) ? (chance(0.5) ? null : id()) : pick(places)));
  if (damaged && chance(0.5)) channels.find((c) => c.id === threads[1]).parent_id = threads[0]; // a thread in a thread
  rows.channels.push(...channels);
  for (const { id: where } of channels) {
    const targets = [['role', guild], ...roles.map((r) => ['role', r]), ...people.map((p) => ['member', p]), ['member', guild], ['role', people[0]]];
    for (const [target_type, target_id] of some(targets, 0.3)) {
      rows.permission_overrides.push({ channel_id: where, target_type, target_id, allow: harm(target_id, bits(0.3)), deny: String(bits(0.4)) });
    }
  }
  asked.push(...channels.map((c) => c.id));
  if (!damaged) sound.push(guild);
}
for (const type of ['dm', 'group_dm', 'dm']) {
  const dm = { id: id(), type, guild_id: null, parent_id: null, deleted_at: null };
  rows.channels.push(dm, { id: id(), type: 'public_thread', guild_id: null, parent_id: dm.id, deleted_at: null });
  for (const user of people.slice(0, type === 'dm' ? 2 : 3)) rows.dm_recipients.push({ channel_id: dm.id, user_id: user });
  asked.push(dm.id, String(last));
}
asked.push(id());

const sql = postgres(process.env.DATABASE_URL, { max: 1, onnotice: () => undefined });
await sql`SET session_replication_role = replica`;
for (const [table, all] of Object.entries(rows)) {
  for (const row of all) await sql`INSERT INTO ${sql(table)} ${sql(row)}`;
}
await sql.end();

const answers = {};
for (const user of people) {
  const inServer = async (guild) => {
    const [g, u] = [BigInt(guild), BigInt(user)];
    const seen = async (more) => (await listViewableGuildChannelIds(g, u, more)).map(String).sort((a, b) => a - b);
    const isIn = await ensureMember(g, u).then(() => true, () => false);
    // Their rights in it, the channels they see, those of which they see the past.
    return [guild, [isIn ? String(await computeMemberGuildPermissions(g, u)) : null, await seen(), await seen({ alsoRequire: Permissions.READ_MESSAGE_HISTORY })]];
  };
  const said = (check) => check.then(() => 'yes', (e) => `${e.status} ${e.message}`);
  // Everything about one server at once, for who is about to change it.
  const running = async (guild) => {
    const [g, u] = [BigInt(guild), BigInt(user)];
    const inIt = rows.channels.filter((c) => c.guild_id === guild);
    const access = await computeMemberGuildChannelAccess(g, u);
    const places = inIt.filter((c) => c.type !== 'guild_category' && c.type !== 'public_thread' && !c.deleted_at);
    const above = [null, ...inIt.filter((c) => c.type === 'guild_category' && !c.deleted_at).map((c) => c.id)];
    const big = (id) => (id === null ? null : BigInt(id));
    // Out of the category it is in, even a deleted one, and out of any other.
    const gains = places.flatMap((c) => [...new Set([c.parent_id, ...above])].flatMap((from) => above.map((to) => [c.id, from, to, access.moveGains(BigInt(c.id), big(from), big(to))])));
    const roles = [...rows.roles.filter((r) => r.guild_id === guild).map((r) => r.id), String(last)];
    return [guild, {
      rights: Object.fromEntries([...access.perms].map(([c, p]) => [c, String(p)])),
      listed: [...access.listed].map(String).sort((a, b) => a - b),
      exceptions: [...access.overridden].map(String).sort((a, b) => a - b),
      gains: gains.filter(([, , , bits]) => bits).map(([c, from, to, bits]) => [c, from, to, String(bits)]),
      grants: Object.fromEntries(await Promise.all(inIt.map(async (c) => [c.id, String(await computeOverrideGrantPermissions({ id: BigInt(c.id), guildId: g, type: c.type, parentId: big(c.parent_id) }, u))]))),
      roles: Object.fromEntries(await Promise.all(roles.map(async (r) => [r, await said(assertCanManageRole(g, u, BigInt(r)))]))),
      people: Object.fromEntries(await Promise.all([...people, String(last)].map(async (p) => [p, await said(assertCanManageMember(g, u, BigInt(p)))]))),
      banned: Object.fromEntries(await Promise.all([...people, String(last)].map(async (p) => [p, await said(assertCanManageMember(g, u, BigInt(p), true))]))),
    }];
  };
  answers[user] = {
    rights: Object.fromEntries(await Promise.all(asked.map(async (c) => [c, String(await computeMemberChannelPermissions(BigInt(c), BigInt(user)))]))),
    servers: Object.fromEntries(await Promise.all(sound.map(inServer))),
    running: Object.fromEntries(await Promise.all(sound.map(running))),
  };
}
// A row a line, without what is null.
const line = (row) => JSON.stringify(row, (_, v) => v ?? undefined);
const table = ([name, all]) => `"${name}":[\n${all.map(line).join(',\n')}\n]`;
writeFileSync(process.argv[2], `{"rows":{${Object.entries(rows).map(table).join(',\n')}},\n"answers":${JSON.stringify(answers)}}\n`);
process.exit(0);
