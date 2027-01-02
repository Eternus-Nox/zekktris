/**
 * How the Zekk Pet moves
 * ----------------------
 * Worked out from the clock alone: `pose(now)` says how to draw the pet at that
 * moment, in the units of its 100-unit box. Always: it bobs (an egg wobbles, a
 * sleeping pet breathes under rising Zs). A lively one (in the chat and on its
 * card) also blinks every 3 to 6 seconds and does something small every 6 to
 * 12: a hop, a look around, a wiggle, a turn. The chat makes it hop and shake
 * besides. No React, no DOM: ZekkPetArt draws it.
 */

import type { petMotion } from './petArt';

type PetIdle = ReturnType<typeof petMotion>;

export type PetAct = 'hop' | 'look' | 'wiggle' | 'turn' | 'shake';

const ACT_MS: Record<PetAct, number> = { hop: 560, look: 2000, wiggle: 900, turn: 900, shake: 650 };
/** What a lively one does by itself. */
const OWN_ACTS = ['hop', 'look', 'wiggle', 'turn'] as const;
const BLINK_MS = 170;
/** The least time between two hops for messages. */
export const HOP_GAP_MS = 2_000;

export interface PetPose {
  x: number;
  y: number;
  /** Degrees, about the ground it stands on. */
  tilt: number;
  scaleX: number;
  scaleY: number;
  /** Where the face looks: -1 left, 1 right. */
  look: number;
  /** How far the eyes are open, 0 to 1. */
  eyes: number;
  /** It shows its back (half-way round a turn). */
  back: boolean;
  /** How far the Zs have come, 0 to 1 over and over. */
  zs: number;
}

const TAU = 2 * Math.PI;
const part = (now: number, ms: number) => (now % ms) / ms;
const smooth = (p: number) => p * p * (3 - 2 * p);

export class PetMover {
  private act: { kind: PetAct; at: number } | null = null;
  private lastOwn: PetAct | null = null;
  private blinkAt = 0;
  private nextBlink: number | null = null;
  private nextAct: number | null = null;
  private lastHop = -Infinity;

  constructor(private readonly random: () => number = Math.random) {}

  private between(low: number, high: number): number {
    return low + this.random() * (high - low);
  }

  /** A hop: for a message (at most one in two seconds), or `always` for a tap. */
  hop(now: number, always = false): void {
    if (!always && now - this.lastHop < HOP_GAP_MS) return;
    this.lastHop = now;
    this.act = { kind: 'hop', at: now };
  }

  shake(now: number): void {
    this.act = { kind: 'shake', at: now };
  }

  /** How the pet stands at `now`. `lively`: with blinks and acts of its own. */
  pose(now: number, idle: PetIdle, lively: boolean): PetPose {
    const pose: PetPose = { x: 0, y: 0, tilt: 0, scaleX: 1, scaleY: 1, look: 0, eyes: 1, back: false, zs: part(now, 3600) };
    if (idle === 'breathe') {
      const breath = (1 - Math.cos(TAU * part(now, 3200))) / 2;
      pose.scaleX = pose.scaleY = 1 + 0.03 * breath;
    } else {
      pose.scaleY = 1 + 0.012 * Math.sin(TAU * part(now, 2400));
      pose.scaleX = 2 - pose.scaleY;
      if (idle === 'bob') pose.y = -2 * Math.cos(TAU * part(now, 2400));
      else {
        // One little wobble (left, right, left) every three seconds.
        const p = part(now, 3000) / 0.24;
        if (p < 1) pose.tilt = -4 * Math.sin(3 * Math.PI * p);
      }
    }
    if (lively && idle === 'bob') this.live(now, pose);
    if (this.act) this.play(now, this.act, pose);
    return pose;
  }

  private live(now: number, pose: PetPose): void {
    this.nextBlink ??= now + this.between(3000, 6000);
    this.nextAct ??= now + this.between(6000, 12000);
    if (now >= this.nextBlink) {
      this.blinkAt = now;
      this.nextBlink = now + this.between(3000, 6000);
    }
    const blink = (now - this.blinkAt) / BLINK_MS;
    if (this.blinkAt && blink < 1) pose.eyes = 1 - 0.92 * Math.sin(Math.PI * blink);
    if (now >= this.nextAct) {
      this.nextAct = now + this.between(6000, 12000);
      if (this.act) return;
      const others = OWN_ACTS.filter((a) => a !== this.lastOwn);
      this.lastOwn = others[Math.min(others.length - 1, Math.floor(this.random() * others.length))]!;
      this.act = { kind: this.lastOwn, at: now };
    }
  }

  private play(now: number, act: { kind: PetAct; at: number }, pose: PetPose): void {
    const p = (now - act.at) / ACT_MS[act.kind];
    if (p >= 1) {
      this.act = null;
      return;
    }
    if (p < 0) return;
    switch (act.kind) {
      case 'hop': {
        // Down, up through the air, and down again.
        const air = Math.min(1, Math.max(0, (p - 0.15) / 0.65));
        const press = p < 0.15 ? Math.sin(Math.PI * (p / 0.15)) : p > 0.8 ? Math.sin(Math.PI * ((p - 0.8) / 0.2)) : 0;
        pose.y -= 16 * Math.sin(Math.PI * air);
        pose.scaleY *= 1 - 0.1 * press;
        pose.scaleX *= 1 + 0.07 * press;
        break;
      }
      case 'look':
        // To one side, a while there, to the other side, and back.
        pose.look =
          p < 0.15 ? -smooth(p / 0.15) : p < 0.4 ? -1 : p < 0.6 ? -1 + 2 * smooth((p - 0.4) / 0.2) : p < 0.85 ? 1 : 1 - smooth((p - 0.85) / 0.15);
        break;
      case 'wiggle':
        pose.tilt += 7 * Math.sin(3 * TAU * p) * (1 - p);
        break;
      case 'turn': {
        const round = Math.cos(TAU * smooth(p));
        // Never quite edge on: a pet has a belly.
        pose.scaleX *= Math.max(0.35, Math.abs(round));
        pose.back = round < 0;
        pose.look = Math.sin(TAU * smooth(p));
        break;
      }
      case 'shake':
        pose.x += 5 * Math.sin(4 * TAU * p) * (1 - p);
        pose.tilt += 5 * Math.sin(4 * TAU * p) * (1 - p);
        break;
    }
  }
}
