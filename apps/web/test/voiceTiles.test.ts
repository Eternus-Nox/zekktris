import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ParticipantTile } from '../src/app/VoiceView';
import type { VoiceTrackInfo } from '../src/lib/voice';

/**
 * In a call nobody's picture opens by itself: each person's tile has a button
 * for it. With one's own camera on, that is the small tile in the row below.
 */
const streams = [
  { userId: '7', kind: 'camera', trackSid: 'TR_cam' },
  { userId: '7', kind: 'screen', trackSid: 'TR_screen' },
] as VoiceTrackInfo[];

const tile = (more: object) =>
  renderToStaticMarkup(
    createElement(ParticipantTile, {
      userId: '7',
      label: 'Sam',
      speaking: false,
      muted: false,
      deaf: false,
      unwatchedStreams: streams,
      onJoinStream: () => {},
      ...more,
    }),
  );

describe("the buttons that open somebody's picture", () => {
  it.each([
    ['large', {}],
    ['small', { compact: true }],
  ])('are on the %s tile', (_, size) => {
    const html = tile(size);
    expect(html).toContain('View Webcam');
    expect(html).toContain('Join Stream');
    expect(html).toContain('title="View Sam&#x27;s webcam"');
  });

  it('are not on your own tile, nor when nothing is left to open', () => {
    for (const more of [{ isSelf: true }, { isSelf: true, compact: true }, { unwatchedStreams: [] }, { unwatchedStreams: undefined }])
      expect(tile(more)).not.toMatch(/View Webcam|Join Stream/);
  });

  it('are given to everybody who is in the call, in both places', () => {
    const page = readFileSync(new URL('../src/app/VoiceView.tsx', import.meta.url), 'utf8');
    const places = page.split('<ParticipantTile').slice(1).map((rest) => rest.slice(0, rest.indexOf('/>')));
    const present = places.filter((place) => !place.includes('hideName')); // without a name: somebody who is leaving
    expect(present).toHaveLength(2);
    for (const place of present) expect(place).toContain('onJoinStream={startViewing}');
  });
});
