import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { asCommand, matching, typedName } from '../src/lib/botCommands';
import { OWN_COMMANDS, transformSlashCommand } from '../src/lib/slashCommands';

const command = (name: string, botId = '1') => ({ id: `${botId}-${name}`, botId, botName: `Bot ${botId}`, name, description: name });

describe('commands of bots in the text box', () => {
  it('are looked for while the name is typed, and only at the very start', () => {
    expect(typedName('/', 1)).toBe('');
    expect(typedName('/Pi', 3)).toBe('pi');
    for (const text of ['', 'a /pi', ' /pi', '//', '/pi ', '/pi x', '/usr/bin', '/é']) expect(typedName(text, text.length), text).toBeNull();
    expect(typedName('/ping', 3)).toBeNull();
    expect(typedName('/ping now', 5)).toBe('ping');
  });

  it('show each name once, and no bot if two have it', () => {
    const all = [command('roll'), command('ping'), command('pin', '2'), command('ping', '2'), command('ping', '3')];
    expect(matching(all, 'pi').map((one) => [one.name, one.botName])).toEqual([['pin', 'Bot 2'], ['ping', '']]);
    expect(matching(all, '').length).toBe(3);
    expect(matching(all, 'x')).toEqual([]);
    expect(matching([command('ping'), command('ping')], '')[0]!.botName).toBe('Bot 1');
    expect(matching(Array.from({ length: 20 }, (_, i) => command(`c${i}`)), 'c').length).toBe(8);
  });

  it('never take what belongs to Zekktris itself', () => {
    const all = [...OWN_COMMANDS].map((name) => command(name));
    expect(matching(all, '')).toEqual([]);
    for (const name of OWN_COMMANDS) {
      expect(asCommand(`/${name} something`, all)).toBeNull();
      expect(transformSlashCommand(`/${name} something`).matched).toBe(true);
    }
    const written = readFileSync(new URL('../src/lib/slashCommands.ts', import.meta.url), 'utf8').matchAll(/case '([a-z]+)'/g);
    expect([...written].map((one) => one[1]).sort()).toEqual([...OWN_COMMANDS].sort());
  });

  it('are run only if the server has them; everything else stays a message', () => {
    const all = [command('ping'), command('roll')];
    expect(asCommand('/ping', all)).toEqual({ name: 'ping', argText: '' });
    expect(asCommand('  /ROLL  2d6\nplease ', all)).toEqual({ name: 'roll', argText: '2d6\nplease' });
    for (const text of ['/shrug', '/pingpong', 'ping', '!ping', '/', '/ ping', '/usr/bin', 'say /ping']) expect(asCommand(text, all), text).toBeNull();
  });
});
