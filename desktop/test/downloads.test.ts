// Run with `npm test` (Node 22.18+ runs TypeScript directly).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROGRESS_EVENT_MIN_MS, aggregateProgress, shouldSendProgress } from '../src/downloads.ts';

test('no downloads removes the bar', () => {
  assert.equal(aggregateProgress([]), -1);
});

test('one download with a size is its own fraction', () => {
  assert.equal(aggregateProgress([{ received: 25, total: 100 }]), 0.25);
  assert.equal(aggregateProgress([{ received: 100, total: 100 }]), 1);
});

test('several downloads share one bar, weighted by size', () => {
  // 10 of 20 and 30 of 180: 40 of 200.
  assert.equal(
    aggregateProgress([
      { received: 10, total: 20 },
      { received: 30, total: 180 },
    ]),
    0.2,
  );
});

test('downloads without a size are indeterminate alone, and left out beside sized ones', () => {
  assert.equal(aggregateProgress([{ received: 5_000, total: 0 }]), 2);
  assert.equal(
    aggregateProgress([
      { received: 5_000, total: 0 },
      { received: 50, total: 100 },
    ]),
    0.5,
  );
});

test('the fraction stays within 0..1 whatever the counts say', () => {
  assert.equal(aggregateProgress([{ received: 150, total: 100 }]), 1);
  assert.equal(aggregateProgress([{ received: -5, total: 100 }]), 0);
});

test('progress events to the page are throttled; end states always go', () => {
  assert.equal(shouldSendProgress(null, 1_000, 'progressing'), true);
  assert.equal(shouldSendProgress(1_000, 1_000 + PROGRESS_EVENT_MIN_MS - 1, 'progressing'), false);
  assert.equal(shouldSendProgress(1_000, 1_000 + PROGRESS_EVENT_MIN_MS, 'progressing'), true);
  for (const state of ['completed', 'cancelled', 'interrupted'] as const) {
    assert.equal(shouldSendProgress(1_000, 1_001, state), true);
  }
});
