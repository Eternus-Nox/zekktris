import type { GuildCommand } from '@zekktris/client';
import { OWN_COMMANDS } from './slashCommands';

/** The name being typed, "" right after the slash. Null: this isn't a command, or the caret has left its name. */
export function typedName(text: string, caret: number): string | null {
  const name = /^\/([a-z0-9_-]{0,32})$/i.exec(text.slice(0, caret))?.[1];
  return name === undefined || /^\S/.test(text.slice(caret)) ? null : name.toLowerCase();
}

/** The commands that begin like this, each name once. If two bots have the same one, the server decides whose it is, so neither is named. */
export function matching(commands: GuildCommand[], typed: string): GuildCommand[] {
  const byName = new Map<string, GuildCommand>();
  for (const one of commands) {
    if (!one.name.startsWith(typed) || OWN_COMMANDS.has(one.name)) continue;
    const there = byName.get(one.name);
    byName.set(one.name, there && there.botId !== one.botId ? { ...there, botName: '' } : (there ?? one));
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 8);
}

/** "/roll 2d6" as a command of this server. Null: it is an ordinary message. */
export function asCommand(text: string, commands: GuildCommand[]): { name: string; argText: string } | null {
  const [, typed, argText = ''] = /^\/([a-z0-9_-]{1,32})(?:\s+([\s\S]*))?$/i.exec(text.trim()) ?? [];
  const name = typed?.toLowerCase();
  return name && !OWN_COMMANDS.has(name) && commands.some((one) => one.name === name) ? { name, argText: argText.trim() } : null;
}
