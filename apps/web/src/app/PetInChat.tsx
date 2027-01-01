/**
 * PetInChat
 * ---------
 * The Zekk Pet floating over the messages of a 1:1 DM. It is always about
 * something (lib/petMotion), hops when a message comes or goes and shakes at a
 * poke. It can be dragged anywhere and glides to the nearer side when it is let
 * go (lib/petPlace keeps the place); a tap makes it hop and opens its card.
 *
 * Lies in a layer over the messages that takes no touch of its own, and never
 * changes the list. "Show in chat" in the card sends it to the header instead.
 */

import { useEffect, useRef, useState, type MouseEvent, type PointerEvent, type WheelEvent } from 'react';
import { flushSync } from 'react-dom';
import { GatewayEvent, type PetDTO } from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { ZekkPetArt } from '../lib/ZekkPetArt';
import { PetMover } from '../lib/petMotion';
import { useMotion } from '../lib/motionPrefs';
import { petPlaceAt, petPlaceStyle, setPetPlace, usePetPlace } from '../lib/petPlace';
import { petArtProgress } from '../lib/zekkPet';
import { pokedJustNow } from './PokeBalloons';
import { usePetLabel } from './ZekkPet';

/** A finger that moved less than this has tapped. */
const DRAG_PX = 6;
const GLIDE_MS = 350;
/** The hop is seen before the card covers it. */
const CARD_AFTER_MS = 260;

export function PetInChat({
  channelId,
  pet,
  newestId,
  count,
  onOpen,
}: {
  channelId: string;
  pet: PetDTO;
  /** The newest message, and how many are loaded: both change with a new one. */
  newestId: string | undefined;
  count: number;
  onOpen: () => void;
}) {
  const label = usePetLabel(pet);
  const moves = useMotion('pet');
  const place = usePetPlace();
  const [mover] = useState(() => new PetMover());
  const [held, setHeld] = useState(false);
  const layer = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  /** Where it was taken, where that lies in the pet, and where the pet is now. */
  const drag = useRef<{ x: number; y: number; inX: number; inY: number; left: number; top: number; far: boolean } | null>(null);
  const dragged = useRef(false);
  const opening = useRef(0);
  useEffect(() => () => window.clearTimeout(opening.current), []);

  const asleep = pet.mood === 'asleep';
  const last = useRef({ newestId, count });
  useEffect(() => {
    const before = last.current;
    last.current = { newestId, count };
    // Not for the chat's first page, nor for an own message that was only confirmed.
    if (!asleep && before.newestId && newestId !== before.newestId && count > before.count) {
      mover.hop(performance.now());
    }
  }, [newestId, count, asleep, mover]);

  // Opened with a new poke in it.
  useEffect(() => {
    if (pokedJustNow(channelId)) mover.shake(performance.now());
  }, [channelId, mover]);

  const { gateway } = useAuth();
  useEffect(
    () =>
      gateway.on<{ channel_id: string }>(GatewayEvent.POKE, (d) => {
        if (d.channel_id === channelId) mover.shake(performance.now());
      }),
    [gateway, channelId, mover],
  );

  function onPointerDown(e: PointerEvent<HTMLButtonElement>) {
    dragged.current = false;
    if (e.button !== 0 || !e.isPrimary) return;
    const el = e.currentTarget;
    const area = el.offsetParent?.getBoundingClientRect();
    if (!area) return;
    el.setPointerCapture(e.pointerId);
    // As it is seen: it may still be gliding.
    const seen = el.getBoundingClientRect();
    const [left, top] = [seen.left - area.left, seen.top - area.top];
    drag.current = { x: e.clientX, y: e.clientY, inX: e.clientX - left, inY: e.clientY - top, left, top, far: false };
  }

  function onPointerMove(e: PointerEvent<HTMLButtonElement>) {
    const d = drag.current;
    const el = e.currentTarget;
    const area = el.offsetParent;
    if (!d || !area) return;
    if (!d.far) {
      if (Math.hypot(e.clientX - d.x, e.clientY - d.y) < DRAG_PX) return;
      d.far = dragged.current = true;
      for (const glide of el.getAnimations()) glide.cancel();
      setHeld(true);
    }
    // Inside the messages, whatever the finger does.
    const within = (at: number, room: number) => Math.min(Math.max(0, room), Math.max(0, at));
    d.left = within(e.clientX - d.inX, area.clientWidth - el.offsetWidth);
    d.top = within(e.clientY - d.inY, area.clientHeight - el.offsetHeight);
    el.style.transform = `translate(${d.left - el.offsetLeft}px, ${d.top - el.offsetTop}px)`;
  }

  function letGo() {
    const d = drag.current;
    const el = button.current;
    drag.current = null;
    if (!d?.far || !el?.offsetParent) return;
    const area = { width: el.offsetParent.clientWidth, height: el.offsetParent.clientHeight };
    const { left, top } = d;
    flushSync(() => {
      setHeld(false);
      setPetPlace(petPlaceAt(left, top, area));
    });
    // It has its new place; the eye follows from where it was let go.
    el.style.transform = '';
    el.animate(
      [{ transform: `translate(${left - el.offsetLeft}px, ${top - el.offsetTop}px)` }, { transform: 'none' }],
      { duration: moves ? GLIDE_MS : 0, easing: 'cubic-bezier(0.3, 1.35, 0.6, 1)' },
    );
  }

  function onClick(e: MouseEvent<HTMLButtonElement>) {
    // The click that ends a drag. Not every drag ends in one, and a key
    // (detail 0) never means it.
    if (dragged.current && e.detail > 0) {
      dragged.current = false;
      return;
    }
    // Safari leaves the focus where it was, in the text box: the card would
    // give it back there and bring the keyboard up.
    button.current?.focus({ preventScroll: true });
    mover.hop(performance.now(), true);
    window.clearTimeout(opening.current);
    opening.current = window.setTimeout(onOpen, moves ? CARD_AFTER_MS : 0);
  }

  /** The wheel is meant for the messages, which lie beside it and not around it. */
  function onWheel(e: WheelEvent<HTMLButtonElement>) {
    const list = layer.current?.parentElement?.querySelector('[data-message-list]');
    if (!list || e.ctrlKey) return;
    // Firefox counts a wheel in lines.
    const by = e.deltaMode === 1 ? e.deltaY * 20 : e.deltaY;
    // So that the list knows it is the reader who scrolls.
    list.dispatchEvent(new globalThis.WheelEvent('wheel', { deltaY: by, bubbles: true }));
    list.scrollBy(0, by);
  }

  return (
    // No z-index: over the messages by its place in the page, and under what
    // opens from the text box (the emoji picker can't climb over a number).
    <div ref={layer} className="absolute inset-0 overflow-hidden pointer-events-none">
      <button
        ref={button}
        type="button"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={letGo}
        onPointerCancel={letGo}
        onWheel={onWheel}
        onContextMenu={(e) => e.preventDefault()}
        onClick={onClick}
        className={`absolute w-[76px] h-[76px] flex items-center justify-center rounded-full pointer-events-auto touch-none select-none [-webkit-touch-callout:none] ${
          held ? 'cursor-grabbing' : 'cursor-grab'
        }`}
        style={petPlaceStyle(place)}
        title={label}
        aria-label={label}
      >
        <span
          className={`pointer-events-none transition-transform duration-150 drop-shadow-[0_2px_5px_rgba(0,0,0,0.4)] ${held ? 'scale-110' : ''}`}
        >
          <ZekkPetArt
            stage={pet.status === 'invited' ? 'egg' : pet.stage}
            mood={pet.mood}
            progress={petArtProgress(pet)}
            size={72}
            mover={mover}
          />
        </span>
      </button>
    </div>
  );
}
