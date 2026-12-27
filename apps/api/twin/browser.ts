/** Browsers and apps that somebody is signed in to: they hold a cookie. And
 *  what else it takes to sign in, in the form in which it is kept. */
import { createCipheriv, createHash, createHmac, randomBytes } from 'node:crypto';
import type { Answer, Row } from './side';
import type { Options } from './twin';
import type { Person, World } from './world';

/** Someone at one of their devices. */
export interface Device extends Person {
  cookie: string;
}

export const PASSWORD = 'correct horse';
/** What is kept of it. */
export const KEPT_PASSWORD =
  'scrypt-v1$000102030405060708090a0b0c0d0eff$0cd3940de4471eab8dd83a85790eab97fbbf8587e47076a15eacdbdf00d1ea2b03787a22bdc1706e7b681536771d290a61706eb1622bb7b0081686696a5cdd60';

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** As lib/fieldCrypto.ts does it. */
export function sealed(text: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.FIELD_ENCRYPTION_KEY!, 'hex'), iv);
  const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return `enc:v1:${[iv, cipher.getAuthTag(), data].map((part) => part.toString('base64url')).join(':')}`;
}

/** What an authenticator shows (RFC 6238), so many steps from now. Not in the
 *  last moment of a step: one side could take it for the one before. */
export async function shown(secret: string, steps = 0): Promise<string> {
  const left = 30_000 - (Date.now() % 30_000);
  if (left < 3000) await new Promise((go) => setTimeout(go, left));
  const bits = [...secret].map((c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from(bits.match(/.{8}/g)!.map((byte) => parseInt(byte, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000) + steps));
  const mac = createHmac('sha1', key).update(step).digest();
  return String((mac.readUInt32BE(mac.at(-1)! & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// ── What the town doesn't have by itself ───────────────────────────────

/** Theirs, whoever has a second factor. */
export const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';

export const mail = (world: World, who: Person): string => `${who.name}.${world.number}@example.test`;

export function change(world: World, who: Person, more: Row): void {
  Object.assign(world.tables.get('users')!.find(({ id }) => id === who.id)!, more);
}

/** Everybody has a password that somebody knows. */
export function passwords(world: World): void {
  for (const row of world.tables.get('users')!) row.password_hash = KEPT_PASSWORD;
}

/** What is kept, under seal, of a code that is written down. */
export const kept = (written: string): string => sha256(written.replaceAll('-', ''));

export function secondFactor(world: World, who: Person, more: Row = {}, ...written: string[]): void {
  change(world, who, { totp_enabled: true, totp_secret: sealed(SECRET), totp_verified_at: world.at(-3_600_000), ...more });
  for (const one of written) world.add('user_recovery_codes', { user_id: who.id, code_hash: sealed(kept(one)) });
}

/** Has signed in there a while ago. */
export function device(world: World, who: Person, more: Row = {}): Device {
  const session = world.id();
  const token = `${session}_`.padEnd(43, '-aB9');
  world.add('sessions', {
    id: session, user_id: who.id, refresh_token_hash: sha256(token + process.env.JWT_REFRESH_SECRET), expires_at: world.at(86_400_000), created_at: world.at(-3_600_000), last_used_at: world.at(world.tick()), ...more,
  });
  return { ...who, session, token: `Bearer ${world.token(who.id, session)}`, cookie: `zekktris_refresh=${token}` };
}

/** Whatever goes with a sign-in: where it gets notifications, and what somebody
 *  who has stolen it could come back with. */
export function leftBehind(world: World, at: Person): void {
  world.phone(at, 'ios', `e${at.session}`);
  world.phone(at, 'android', `${at.session}:`);
  world.browser(at, '201');
  const code = `90${at.id.slice(-14)}`;
  world.redis.push(['SET', `zekktris:quicklogin:code:${code}`, at.id, 'EX', '90'], ['SET', `zekktris:quicklogin:user:${at.id}`, code, 'EX', '90']);
  for (const used_at of [null, null, world.at(-3_600_000)]) {
    const id = world.id();
    world.add('email_change_requests', { id, user_id: at.id, token_hash: `t${id}`, new_email: `${id}@example.test`, expires_at: world.at(3_600_000), used_at });
  }
}

/** The device on which somebody has just signed in, or renewed that. */
export function signedIn(who: Person, answer: Answer): Device {
  const { accessToken } = answer.json as { accessToken: string };
  const { sid } = JSON.parse(Buffer.from(accessToken.split('.')[1]!, 'base64url').toString()) as { sid: string };
  return { ...who, session: sid, token: `Bearer ${accessToken}`, cookie: answer.headers['set-cookie']!.split(';')[0]! };
}

/** What a request from there has with it. */
export function from({ cookie }: Device, more: Record<string, string> = {}): Options {
  return { headers: { cookie, ...more } };
}
