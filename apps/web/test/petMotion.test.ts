import { describe, it, expect } from 'vitest';
import { HOP_GAP_MS, PetMover, type PetPose } from '../src/lib/petMotion';
import { PET_BELOW, PET_BOX, PET_EDGE, PET_HOME, parsePetPlace, petPlaceAt, petPlaceStyle } from '../src/lib/petPlace';
import { motionOn } from '../src/lib/motionPrefs';

/** By chance, but the same each time. */
function dice(seed = 7): () => number {
  let a = seed;
  return () => ((a = (a * 16807) % 2147483647) - 1) / 2147483646;
}

/** Every pose of `seconds`, 30 a second, as the page asks for them. */
function film(mover: PetMover, seconds: number, idle: 'bob' | 'wobble' | 'breathe' = 'bob', lively = true, from = 50_000) {
  const out: Array<PetPose & { at: number }> = [];
  for (let t = 0; t < seconds * 1000; t += 33) out.push({ ...mover.pose(from + t, idle, lively), at: from + t });
  return out;
}

const shape = (p: PetPose) => [p.x, p.y, p.tilt, p.scaleX, p.scaleY].map((n) => n.toFixed(4)).join();

describe('the pet moves', () => {
  it('always: no second in which it stands still, whatever it is', () => {
    for (const idle of ['bob', 'wobble', 'breathe'] as const) {
      const poses = film(new PetMover(dice()), 20, idle);
      for (let i = 0; i + 30 < poses.length; i += 30) {
        expect(new Set(poses.slice(i, i + 30).map(shape)).size).toBeGreaterThan(10);
      }
    }
  });

  it('blinks every three to six seconds, briefly', () => {
    const shut = film(new PetMover(dice()), 120).filter((p) => p.eyes < 0.6);
    const blinks = shut.filter((p, i) => i === 0 || p.at - shut[i - 1]!.at > 500).map((p) => p.at);
    expect(blinks.length).toBeGreaterThan(18);
    for (let i = 1; i < blinks.length; i++) {
      expect(blinks[i]! - blinks[i - 1]!).toBeGreaterThan(2800);
      expect(blinks[i]! - blinks[i - 1]!).toBeLessThan(6300);
    }
    expect(shut.length / blinks.length).toBeLessThan(6);
  });

  it('does each of its small acts now and then, six to twelve seconds apart', () => {
    const poses = film(new PetMover(dice()), 300);
    expect(poses.some((p) => p.y < -10)).toBe(true); // a hop
    expect(poses.some((p) => p.look === -1) && poses.some((p) => p.look === 1)).toBe(true); // a look around
    expect(poses.some((p) => Math.abs(p.tilt) > 3)).toBe(true); // a wiggle
    expect(poses.some((p) => p.back)).toBe(true); // a turn
    const acting = poses.filter((p) => p.look !== 0 || p.tilt !== 0 || p.y < -2.01 || p.back);
    const starts = acting.filter((p, i) => i === 0 || p.at - acting[i - 1]!.at > 2500).map((p) => p.at);
    expect(starts.length).toBeGreaterThanOrEqual(22);
    expect(starts.length).toBeLessThanOrEqual(50);
  });

  it('an egg only wobbles, and a sleeping pet only breathes', () => {
    for (const idle of ['wobble', 'breathe'] as const) {
      const poses = film(new PetMover(dice()), 120, idle);
      expect(poses.every((p) => p.eyes === 1 && p.look === 0 && !p.back && p.x === 0 && p.y === 0)).toBe(true);
      expect(Math.max(...poses.map((p) => Math.abs(p.tilt)))).toBeCloseTo(idle === 'wobble' ? 4 : 0, 1);
    }
  });

  it('one that is not lively only bobs', () => {
    const poses = film(new PetMover(dice()), 120, 'bob', false);
    expect(poses.every((p) => p.eyes === 1 && p.look === 0 && p.tilt === 0 && Math.abs(p.y) <= 2)).toBe(true);
  });

  it('hops for a message at most once in two seconds, and for a tap always', () => {
    const top = (m: PetMover, from: number) => Math.min(...film(m, 0.6, 'bob', false, from).map((p) => p.y));
    const m = new PetMover(dice());
    m.hop(10_000);
    expect(top(m, 10_000)).toBeLessThan(-12);
    m.hop(11_000);
    expect(top(m, 11_000)).toBeGreaterThanOrEqual(-2);
    m.hop(11_700, true);
    expect(top(m, 11_700)).toBeLessThan(-12);
    m.hop(11_700 + HOP_GAP_MS);
    expect(top(m, 11_700 + HOP_GAP_MS)).toBeLessThan(-12);
  });

  it('shakes to both sides, and stands straight afterwards', () => {
    const m = new PetMover(dice());
    m.shake(10_000);
    const xs = film(m, 0.6, 'bob', false, 10_000).map((p) => p.x);
    expect(Math.min(...xs)).toBeLessThan(-2);
    expect(Math.max(...xs)).toBeGreaterThan(2);
    expect(film(m, 1, 'bob', false, 10_700).every((p) => p.x === 0 && p.tilt === 0)).toBe(true);
  });

  it('does not make up for acts it missed while nobody looked', () => {
    const m = new PetMover(dice());
    film(m, 1);
    const later = film(m, 5, 'bob', true, 3_600_000);
    expect(later.filter((p) => p.at > 3_602_100).every((p) => p.look === 0 && p.tilt === 0 && !p.back)).toBe(true);
  });
});

describe('the place of the pet', () => {
  const area = { width: 400, height: 600 };
  const lowest = area.height - PET_BOX - PET_BELOW;

  it('begins at the right, in the upper part of the chat', () => {
    expect(PET_HOME.side).toBe('right');
    const middle = PET_EDGE + (1 - PET_HOME.up) * (600 - PET_EDGE - PET_BOX - PET_BELOW) + PET_BOX / 2;
    expect(1 - middle / 600).toBeCloseTo(0.85, 1);
    expect(petPlaceStyle(PET_HOME)).toEqual({ top: `max(8px, calc(8px + ${1 - PET_HOME.up} * (100% - 135px)))`, right: 8 });
  });

  it('glides to the nearer side at the height where it was let go', () => {
    expect(petPlaceAt(250, lowest, area)).toEqual({ side: 'right', up: 0 });
    expect(petPlaceAt(20, PET_EDGE, area)).toEqual({ side: 'left', up: 1 });
    expect(petPlaceAt(161, (lowest + PET_EDGE) / 2, area)).toEqual({ side: 'left', up: 0.5 });
    expect(petPlaceAt(163, 300, area).side).toBe('right');
  });

  it('never leaves the room between the highest and the lowest place', () => {
    expect(petPlaceAt(0, 0, area).up).toBe(1);
    expect(petPlaceAt(0, 999, area).up).toBe(0);
    expect(petPlaceAt(0, 30, { width: 400, height: 90 }).up).toBe(0); // no room at all
  });

  it('is told to the browser, which keeps it right as the area changes', () => {
    expect(petPlaceStyle({ side: 'right', up: 0 })).toEqual({
      top: 'max(8px, calc(8px + 1 * (100% - 135px)))',
      right: 8,
    });
    expect(petPlaceStyle({ side: 'left', up: 1 })).toEqual({ top: 'max(8px, calc(8px + 0 * (100% - 135px)))', left: 8 });
  });

  it('is read back, and anything that is no place is the first one', () => {
    expect(parsePetPlace('{"side":"left","up":0.25}')).toEqual({ side: 'left', up: 0.25 });
    for (const bad of [null, '', 'null', '{', '{"side":"up","up":0}', '{"side":"left","up":7}', '{"side":"left","up":"1"}']) {
      expect(parsePetPlace(bad)).toEqual(PET_HOME);
    }
  });
});

describe('the switches for what moves', () => {
  it('are on, off where the system asks for less motion, and as chosen after that', () => {
    expect(motionOn(null, false)).toBe(true);
    expect(motionOn(null, true)).toBe(false);
    expect(motionOn('on', true)).toBe(true);
    expect(motionOn('off', false)).toBe(false);
  });
});
