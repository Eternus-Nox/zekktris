/**
 * Fills a server that runs on this computer with two people, a server, some
 * messages and two files, so that there is something to look at:
 *
 *   cd apps/api && node scripts/local-data.mjs
 *
 * It only ever talks to localhost:3000, and only if that is a test server.
 * Once for each database.
 */
import { randomBytes } from 'node:crypto';

const HERE = 'http://localhost:3000';
const password = randomBytes(12).toString('hex');

const { publicUrl } = await fetch(`${HERE}/api/v1/instance/info`).then(
  (r) => r.json(),
  () => stop(`Nothing answers at ${HERE}. Start the API first (AGENTS.md, section 3).`),
);
if (publicUrl !== HERE) stop('This is not a local test server. Nothing was done.');

function stop(why) {
  console.error(why);
  process.exit(1);
}

/** Somebody who is signed in, as a function that asks the API. */
async function person(username, displayName) {
  let token = '';
  const ask = async (method, path, body) => {
    const isForm = body instanceof FormData;
    const answer = await fetch(`${HERE}/api/v1${path}`, {
      method,
      headers: {
        ...(token && { authorization: `Bearer ${token}` }),
        ...(body && !isForm && { 'content-type': 'application/json' }),
      },
      body: isForm ? body : body && JSON.stringify(body),
    });
    const json = await answer.json().catch(() => null);
    if (!answer.ok) stop(`${method} ${path}: ${answer.status} ${json?.error?.message ?? ''}`);
    return json;
  };
  const account = { email: `${username}@example.com`, username, displayName, password, dateOfBirth: '1990-01-01' };
  token = (await ask('POST', '/auth/register', account)).accessToken;
  return ask;
}

const sam = await person('sam', 'Sam');
const kim = await person('kim', 'Kim');

const { guild } = await sam('POST', '/guilds', { name: 'Trial' });
// A new server has a category and a text channel, both called "general".
const { channels } = await sam('GET', `/guilds/${guild.id}/channels`);
const room = channels.find((channel) => channel.type === 'guild_text');
const { invite } = await sam('POST', `/channels/${room.id}/invites`, {});
await kim('POST', `/invites/${invite.code}`);

const file = (name, type, bytes) => {
  const form = new FormData();
  form.append('payload_json', JSON.stringify({ content: `Here is ${name}` }));
  form.append('files[0]', new File([bytes], name, { type }));
  return form;
};
const DOT = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const at = `/channels/${room.id}/messages`;
await sam('POST', at, { content: 'Welcome to the trial server' });
await kim('POST', at, { content: 'Thank you! **Bold**, `code` and https://example.com work too.' });
await sam('POST', at, file('notes.txt', 'text/plain', 'a line of notes\n'.repeat(800)));
await kim('POST', at, file('dot.png', 'image/png', Buffer.from(DOT, 'base64')));

console.log(`Sign in at http://localhost:5173 as sam@example.com (owns the server) or kim@example.com.
Password of both, for this database only: ${password}
The channel: http://localhost:5173/channels/${guild.id}/${room.id}
For the admin pages (/admin), in apps/api:  pnpm create-admin --email sam@example.com`);
