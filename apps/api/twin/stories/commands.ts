/** What the bots of a server can be told to do. */
import type { Json } from '../json';
import type { Story } from '../twin';
import { botsHere } from './sending';
import { everyone } from './small-changes-of-servers';
import { places } from './writing';

const commands: Story = {
  name: 'commands: given to bots',
  more(world, town) {
    const bots = botsHere(world, town);
    const command = (bot: string, name: string, guild_id: string | null = null) => {
      world.add('bot_commands', { id: world.id(), bot_id: bots[bot]!.id, guild_id, name, description: `Of ${bot}` });
    };
    for (const bot of Object.keys(bots)) command(bot, bot);
    // Which of several is it?
    for (const bot of ['both', 'ofnick', 'first']) command(bot, 'shared');
    for (const [bot, guild] of [['both', town.meadow], ['blind', town.garden], ['ofnick', town.garden]] as const) command(bot, 'mostly', guild);
    command('first', 'mostly');
    command('first', 'elsewhere', town.meadow);
  },
  async tell({ get, post, world, town }) {
    const { nick, mona, olga, garden, meadow, lost, channels, dms, messages } = town;
    const give = (guild = garden) => `/guilds/${guild}/commands/invoke`;
    const names = [...new Set(world.tables.get('bot_commands')!.map(({ name }) => String(name)))];
    for (const name of [...names, 'nothing', 'First', ' FIRST ']) await post(nick, give(), { channelId: channels.general, name, argText: `a "word" for ${name} 🌷` });
    for (const who of everyone(town)) await post(who, give(), { channelId: channels.general, name: 'first' });
    for (const who of [nick, mona, olga]) for (const channelId of [...places(town), channels.gone, dms.open, '7']) await post(who, give(), { channelId, name: 'ofnick', argText: 'x' });
    const grass = String(world.tables.get('channels')!.find(({ name }) => name === 'grass')!.id);
    for (const guild of [garden, meadow, lost, '7']) for (const channelId of [channels.general, grass]) for (const name of ['both', 'elsewhere', 'mostly']) await post(nick, give(guild), { channelId, name });
    // Their words are read, too: the bot says them again. Not every channel has rules.
    for (const argText of ['weed', 'some WEED here', 'é "x"', '', ' ', 'x'.repeat(2000), 'x'.repeat(2001), '🌷'.repeat(1001), 'half \ud83c', '@everyone', messages.hello!]) {
      for (const who of [nick, mona]) for (const channelId of [channels.general, channels.lobby]) await post(who, give(), { channelId, name: 'first', argText });
    }
    const wrong: Json[] = [{}, [], 'x', null, { name: 'first' }, { channelId: channels.general }, { channelId: 'x', name: '' }, { channelId: channels.general, name: ' ' }, { channelId: channels.general, name: 'x'.repeat(33) }, { channelId: channels.general, name: ` ${'x'.repeat(32)} ` }, { channelId: channels.general, name: 'first', argText: null }, { channelId: channels.general, name: 5, argText: 5 }];
    for (const body of wrong) await post(nick, give(), body);
    await post(nick, give(), { channelId: channels.general, name: 'first', argText: 'x' }, { shaken: true });
    for (const who of [nick, olga]) await get(who, `/guilds/${garden}/commands`);
  },
};

export default [commands];
