import { encryptField } from '../../src/lib/fieldCrypto';
import type { Json } from '../json';
import type { Row } from '../side';
import type { Story } from '../twin';
import type { Person, Town, World } from '../world';

const configOf = (bot: { id: string }) => `/users/@me/bots/${bot.id}/event-config`;
const botOf = (w: World, who: Person, name: string, more: Row = {}) => w.person(name, { is_bot: true, bot_owner_id: who.id, ...more });
const everyone = (town: Town) => [...town.everyone, ...Object.values(town.family)];

const HOOK = 'https://example.test/hook';
const SECRET = `zkbsec_${'5'.repeat(48)}`;

let own: Map<Person, Person>;

const who: Story = {
  name: 'bots: everyone says where events go',
  more(w, town) {
    own = new Map(everyone(town).map((person) => [person, botOf(w, person, `events_${person.name}`)]));
  },
  async tell({ get, put, town }) {
    for (const person of everyone(town)) {
      for (const bot of [own.get(person)!, town.bots[0]!, town.nick]) await put(person, configOf(bot), { url: HOOK });
      await put(person, configOf(own.get(person)!), { url: 'http://example.test/hook' });
      await get(person, '/users/@me/bots');
    }
    const { olga, nick, bots } = town;
    // Bots that are banned, gone, or nobody's; and what is no bot at all.
    for (const bot of [...bots, olga, { id: '7' }, { id: town.garden }]) await put(olga, configOf(bot), { url: HOOK });
    await put(null, configOf(bots[0]!), { url: HOOK });
    await put(nick, configOf(own.get(nick)!), { url: HOOK }, { shaken: true });
    await get(nick, '/users/@me/bots');
  },
};

const ADDRESSES: Json[] = [
  HOOK, `  ${HOOK}  `, '\thttps://exa\nmple.test/a\tb', '\u0001https://example.test/', '\u00a0https://example.test/', '\ufeffhttps://example.test/', 'HTTPS://EXAMPLE.TEST/Hook', 'https:example.test', 'https:/example.test', 'https:///example.test', 'https:\\\\example.test\\a', 'https://example.test', 'https://example.test?a=1#b', 'https://example.test/é 🌷"<>', 'https://bücher.test/', 'https://xn--bcher-kva.test/', 'https://ｅxample.test/',
  'https://user:pass@example.test/', 'https://example.test:8443/', 'https://example.test:443/', 'https://example.test:65536/', 'https://127.0.0.1/', 'https://localhost/', 'https://[::1]/', 'https://10.1/', 'https://0x7f.1/', 'https://1.2.3.4.5/', 'https://a b/', 'https://a%00b/', 'https://', 'https://?', 'https://example.test/%zz', 'https://example.test/\u0000', 'https://example.test/\ud83c',
  'http://example.test/hook', 'HTTP://example.test', 'ftp://example.test/', 'javascript:alert(1)', 'data:text/plain,x', 'mailto:a@example.test', 'file:///etc/passwd', 'blob:https://example.test/x', 'wss://example.test/', 'example.test', '/hook', '//example.test/hook', 'https', 'https:', '', ' ', 'x',
  `https://example.test/${'x'.repeat(3000)}`, `https://example.test/${'🌷'.repeat(3000)}`, `https://${'x'.repeat(300)}.test/`, 5, true, [], {}, [HOOK], { href: HOOK },
];

let kept: { sealed: Person; plain: Person; none: Person };

const what: Story = {
  name: 'bots: which address, and with which secret',
  more(w, { nick }) {
    const before = { updated_at: w.at(-60_000) };
    kept = {
      sealed: botOf(w, nick, 'sealed', { bot_event_url: HOOK, bot_event_secret: encryptField(SECRET), ...before }),
      // From before there was a key.
      plain: botOf(w, nick, 'plain', { bot_event_url: HOOK, bot_event_secret: SECRET, ...before }),
      none: botOf(w, nick, 'none', before),
    };
  },
  async tell({ get, put, town }) {
    const { nick } = town;
    for (const bot of Object.values(kept)) {
      // It keeps its secret for as long as it has an address.
      for (const url of [HOOK, `${HOOK}/2`, null, null, HOOK, HOOK, 'http://example.test/', `${HOOK}/3`]) await put(nick, configOf(bot), { url });
    }
    for (const url of ADDRESSES) await put(nick, configOf(kept.none), { url });
    for (const body of [{}, { url: undefined }, { URL: HOOK }, { url: HOOK, secret: 'mine' }, { url: null, secret: 'mine' }]) await put(nick, configOf(kept.none), body as Json);
    await get(nick, '/users/@me/bots');
  },
};

export default [who, what] satisfies Story[];
