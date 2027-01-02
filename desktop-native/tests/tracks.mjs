// Every track of the calls there are now, and how it is encrypted, as the call server sees it. For tests/call.mjs.
// `LIVEKIT_HTTP_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET` say where it is, as they do for Zekktris.
import { createHmac } from 'node:crypto';

const { LIVEKIT_HTTP_URL: SERVER, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;

/** The call server's own way to ask it something, for somebody who may look at every call. */
async function ask(what, about, video) {
  const now = Math.floor(Date.now() / 1000);
  const text = [{ alg: 'HS256', typ: 'JWT' }, { iss: key, nbf: now - 5, exp: now + 60, video }]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  const pass = `${text}.${createHmac('sha256', secret).update(text).digest('base64url')}`;
  const answer = await fetch(`${SERVER}/twirp/livekit.RoomService/${what}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${pass}` },
    body: JSON.stringify(about),
  });
  if (!answer.ok) throw new Error(`${what}: ${answer.status}`);
  return answer.json();
}

const { rooms = [] } = await ask('ListRooms', {}, { roomList: true });
for (const { name: room } of rooms) {
  const { participants = [] } = await ask('ListParticipants', { room }, { roomAdmin: true, room });
  for (const { identity, tracks = [] } of participants) {
    for (const track of tracks) console.log(identity.slice(-4), track.source ?? 'CAMERA', track.encryption ?? 'NOT ENCRYPTED', track.mimeType);
  }
}
