/**
 * The menu of a row in the channel or DM list, or of a server or a folder in the
 * server bar: a right click opens it at the pointer, a finger held on the row
 * beside that. A click beside it or Escape closes it.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Check } from '../lib/icons';
import { Portal } from '../lib/Portal';

export interface MenuItem {
  label: string;
  icon?: React.ReactNode;
  onClick: () => void;
  destructive?: boolean;
  disabled?: boolean;
  /** One of several choices, ticked if it is the current one. */
  checked?: boolean;
  /** With a line above it. */
  apart?: boolean;
}

export interface MenuPlace {
  x: number;
  y: number;
  /** Where it ends if there isn't room for it below `y`. */
  above?: number;
}

interface FrameProps {
  anchor: MenuPlace;
  onClose: () => void;
  /** Its width and look. */
  className?: string;
  children: ReactNode;
}

export function ChannelMenu({ items, ...frame }: Omit<FrameProps, 'children'> & { items: MenuItem[] }) {
  return (
    <MenuFrame {...frame}>
      <div role="menu" className="py-1">
        {items.map((item) => (
          <button
            key={item.label}
            type="button"
            disabled={item.disabled}
            onClick={() => {
              item.onClick();
              frame.onClose();
            }}
            className={`w-full flex items-center gap-2 px-3 py-1.5 [@media(hover:none)]:py-3 text-left text-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
              item.apart ? 'border-t border-line' : ''
            } ${item.destructive ? 'text-red-400 hover:bg-red-950/40' : 'text-ink-1 hover:bg-bg-3'}`}
            role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
            aria-checked={item.checked}
          >
            {item.icon && <span className={`shrink-0 ${item.destructive ? '' : 'text-ink-3'}`}>{item.icon}</span>}
            <span className="flex-1">{item.label}</span>
            {item.checked && <Check size={14} className="shrink-0 text-accent" />}
          </button>
        ))}
      </div>
    </MenuFrame>
  );
}

export function MenuFrame(props: FrameProps) {
  return (
    <Portal>
      <Frame {...props} />
    </Portal>
  );
}

function Frame({ anchor, onClose, className = 'w-56 rounded-md shadow-2xl', children }: FrameProps) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onClose();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const room = useRef<HTMLDivElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const { x, y, above = y } = anchor;
  const [place, setPlace] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    function fit() {
      const { left, right, top, bottom } = room.current!.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = menu.current!;
      const next = {
        left: Math.max(left, Math.min(x, right - width)),
        top: Math.max(top, Math.min(y + height <= bottom ? y : above - height, bottom - height)),
      };
      setPlace((was) => (was.left === next.left && was.top === next.top ? was : next));
    }
    fit();
    // Something opens in it, or the keyboard takes a part of the window.
    const sizes = new ResizeObserver(fit);
    sizes.observe(room.current!);
    sizes.observe(menu.current!);
    return () => sizes.disconnect();
  }, [x, y, above]);

  return (
    // No text to select in all of this: a finger still held would begin with it.
    <div
      className="fixed inset-0 z-[80] select-none"
      onClick={(e) => e.target === e.currentTarget && onClose()}
      onContextMenu={(e) => {
        // A field keeps the browser's own menu, with Paste.
        if (!(e.target as Element).closest('input, textarea')) e.preventDefault();
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* As far as it may reach: not under the clock or the home bar of a phone. */}
      <div
        ref={room}
        className="absolute inset-x-2 top-[calc(0.5rem+var(--top-edge))] bottom-[max(0.5rem,var(--safe-bottom))] pointer-events-none"
      />
      <div
        ref={menu}
        className={`absolute max-h-[85%] overflow-y-auto bg-bg-1 border border-line ${className}`}
        style={place}
      >
        {children}
      </div>
    </div>
  );
}
