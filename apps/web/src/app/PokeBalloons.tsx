/**
 * PokeBalloons
 * ------------
 * You were poked: the emoji rises through the whole chat, many of them, like
 * balloons, and is gone past the top. Once per poke: on opening the chat while
 * nobody has looked at the poke yet, or when one comes while you are in the
 * chat. Lies over everything and takes no touch. Off with "Pokes float up"
 * (Settings > Appearance).
 *
 * MessageView mounts it; a chat that is left takes its balloons with it.
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAppStateSelector } from '../state/AppState';
import { useMotion } from '../lib/motionPrefs';
import { conversationVisible } from '../lib/onScreen';
import { pokeExpired } from '../lib/pendingPokes';
import { flightMs, pokeBalloons, type Balloon } from '../lib/pokeBalloons';

interface Flight {
  key: string;
  emoji: string;
  balloons: Balloon[];
}

/** The pokes that have flown, or would have. */
const flown = new Set<string>();
let last = { channelId: '', at: 0 };

/** A poke was seen for the first time in this chat a moment ago: its pet, which
    may appear only after that, shakes. */
export function pokedJustNow(channelId: string): boolean {
  return last.channelId === channelId && performance.now() - last.at < 2000;
}

/** `wake` changes when the window comes back to the front. */
export function PokeBalloons({ channelId, wake }: { channelId: string; wake: number }) {
  const poke = useAppStateSelector((v) => v.state.pendingPokes[channelId]);
  const on = useMotion('pokes');
  const [flights, setFlights] = useState<Flight[]>([]);

  // Runs before MessageView marks the poke as seen: a child's effects do.
  useEffect(() => {
    if (!poke || poke.seen || pokeExpired(poke, Date.now()) || !conversationVisible()) return;
    const key = `${channelId}:${poke.id || poke.createdAt}`;
    if (flown.has(key)) return;
    flown.add(key);
    last = { channelId, at: performance.now() };
    if (!on) return;
    setFlights((f) => [...f, { key, emoji: poke.emoji, balloons: pokeBalloons(key, poke.count) }]);
  }, [channelId, poke, on, wake]);

  if (!on || flights.length === 0) return null;
  return (
    <div aria-hidden className="absolute inset-0 z-30 overflow-hidden pointer-events-none select-none">
      {flights.map((f) => (
        <FlightView key={f.key} flight={f} onOver={() => setFlights((all) => all.filter((x) => x !== f))} />
      ))}
    </div>
  );
}

function FlightView({ flight, onOver }: { flight: Flight; onOver: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const onOverRef = useRef(onOver);
  onOverRef.current = onOver;

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const height = box.clientHeight;
    const running: Animation[] = [];
    flight.balloons.forEach((b, i) => {
      const rising = box.children[i] as HTMLElement;
      // Below the bottom edge (top: 100%), and as far again above the top.
      const way = height + 2.4 * b.size;
      running.push(
        rising.animate(
          [
            { transform: 'translateY(0)', opacity: 1 },
            { transform: `translateY(${(-6 / 7) * way}px)`, opacity: 1, offset: 6 / 7 },
            { transform: `translateY(${-way}px)`, opacity: 0 },
          ],
          { duration: b.rise, delay: b.start, fill: 'both' },
        ),
        (rising.firstElementChild as HTMLElement).animate(
          [-b.first, b.first].map((side) => ({
            transform: `translateX(${side * b.sway}px) rotate(${side * b.tilt}deg)`,
          })),
          // Half a period there, half back, as a pendulum does; from the middle.
          {
            duration: b.period / 2,
            delay: b.start - b.period / 4,
            iterations: Infinity,
            direction: 'alternate',
            easing: 'cubic-bezier(0.37, 0, 0.63, 1)',
            fill: 'both',
          },
        ),
      );
    });
    const over = window.setTimeout(() => onOverRef.current(), flightMs(flight.balloons));
    return () => {
      window.clearTimeout(over);
      for (const a of running) a.cancel();
    };
  }, [flight]);

  return (
    <div ref={ref} className="absolute inset-0">
      {flight.balloons.map((b, i) => (
        <span
          key={i}
          className="absolute top-full will-change-transform"
          // Inside both edges while it doesn't sway.
          style={{ left: `calc(${b.x} * (100% - ${b.size}px))`, width: b.size, height: b.size, marginTop: 0.2 * b.size }}
        >
          <span
            className="flex w-full h-full items-center justify-center leading-none will-change-transform"
            style={{ fontSize: 0.86 * b.size }}
          >
            {flight.emoji}
          </span>
        </span>
      ))}
    </div>
  );
}
