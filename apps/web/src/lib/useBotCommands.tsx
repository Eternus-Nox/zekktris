import { useCallback, useRef, useState, type KeyboardEvent, type MutableRefObject } from 'react';
import type { Channel, GuildCommand, RestClient } from '@zekktris/client';
import { Portal } from './Portal';
import { asCommand, matching, typedName } from './botCommands';

const NONE: GuildCommand[] = [];
/** A list this old is asked for again at the next "/". */
const FRESH_MS = 10_000;

/**
 * The commands of a server's bots in the text box: "/" shows them, and a text that is one goes to
 * its bot instead of into the channel. Used like useMentionAutocomplete and useEmojiAutocomplete.
 */
export function useBotCommands({ channel, rest, textareaRef, setValue }: {
  channel: Channel;
  rest: RestClient;
  textareaRef: MutableRefObject<HTMLTextAreaElement | null>;
  setValue: (next: string) => void;
}) {
  const { id: channelId, guildId } = channel;
  const asked = useRef<{ guildId: string; at: number; list: Promise<GuildCommand[]> } | null>(null);
  const [known, setKnown] = useState<{ guildId: string; list: GuildCommand[] } | null>(null);
  const [typed, setTyped] = useState<{ name: string; index: number; left: number; bottom: number } | null>(null);

  const load = useCallback((): Promise<GuildCommand[]> => {
    if (!guildId) return Promise.resolve(NONE);
    if (asked.current?.guildId === guildId && Date.now() - asked.current.at < FRESH_MS) return asked.current.list;
    const list = rest.listGuildCommands(guildId).then(
      ({ commands }) => {
        if (asked.current?.list === list) setKnown({ guildId, list: commands });
        return commands;
      },
      () => {
        if (asked.current?.list === list) asked.current = null;
        return NONE;
      },
    );
    asked.current = { guildId, at: Date.now(), list };
    return list;
  }, [guildId, rest]);

  const shown = typed && known?.guildId === guildId ? matching(known!.list, typed.name) : NONE;
  const index = typed ? Math.min(typed.index, shown.length - 1) : -1;

  const onChange = (text: string, caret: number) => {
    const name = guildId ? typedName(text, caret) : null;
    const box = name === null ? undefined : textareaRef.current?.getBoundingClientRect();
    if (name === null || !box) {
      if (typed) setTyped(null);
      return;
    }
    void load();
    setTyped({ name, index: typed?.name === name ? typed.index : 0, left: box.left, bottom: window.innerHeight - box.top });
  };

  const pick = (one: GuildCommand) => {
    const text = `/${one.name} `;
    setValue(text);
    setTyped(null);
    queueMicrotask(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(text.length, text.length);
    });
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    const one = shown[index];
    if (!typed || !one) return false;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const step = e.key === 'ArrowDown' ? 1 : -1;
      setTyped({ ...typed, index: (index + step + shown.length) % shown.length });
    } else if (e.key === 'Escape') {
      setTyped(null);
    } else if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && one.name !== typed.name)) {
      pick(one);
    } else {
      // Enter on a name that is written out runs it.
      return false;
    }
    e.preventDefault();
    return true;
  };

  /** Gives the text to its bot if it is a command here. Null: it is an ordinary message. */
  const run = async (text: string) => {
    if (!guildId || !text.startsWith('/')) return null;
    const command = asCommand(text, await load());
    return command && rest.invokeCommand(guildId, { channelId, ...command });
  };

  const popover = typed && shown.length > 0 && (
    <Portal>
      <div
        className="fixed z-[70] bg-bg-1 border border-line rounded-lg shadow-2xl overflow-hidden w-80 max-w-[calc(100vw-1rem)]"
        style={{ left: Math.max(8, Math.min(typed.left, window.innerWidth - 328)), bottom: typed.bottom + 4 }}
        onMouseDown={(e) => e.preventDefault()}
      >
        <div className="px-3 py-1.5 text-[0.65rem] uppercase tracking-wider text-ink-3 bg-bg-2 border-b border-line">Bot commands</div>
        <ul>
          {shown.map((one, i) => (
            <li key={one.name}>
              <button
                type="button"
                onClick={() => pick(one)}
                onMouseEnter={() => setTyped({ ...typed, index: i })}
                className={`w-full px-3 py-1.5 text-left text-sm transition-colors ${i === index ? 'bg-bg-3 text-ink-1' : 'text-ink-2'}`}
              >
                <span className="flex items-baseline gap-2">
                  <span className="font-medium truncate">/{one.name}</span>
                  <span className="ml-auto shrink-0 max-w-[45%] truncate text-xs text-ink-3">{one.botName}</span>
                </span>
                <span className="block truncate text-xs text-ink-3">{one.description}</span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Portal>
  );

  return { onChange, onKeyDown, popover, run };
}
