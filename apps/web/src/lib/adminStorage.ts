/**
 * What Admin > Storage says and in which order answers count. No DOM in here,
 * so all of it is tested (test/adminStorage.test.ts).
 */
import type { AdminStorage, StorageCategory, StorageWeight, StorageWeights, StorageWeightSort } from '@zekktris/client';
import { bytesText } from './transferProgress';

export const WEIGHT_SORTS: ReadonlyArray<{ value: StorageWeightSort; label: string }> = [
  { value: 'largest', label: 'Largest first' },
  { value: 'smallest', label: 'Smallest first' },
  { value: 'active', label: 'Most active' },
  { value: 'quiet', label: 'Longest quiet' },
];

/** Whose files are shown. */
export interface FileOwner {
  of: 'servers' | 'users';
  id: string;
  name: string;
}

/** "1 file", "1,204 files" */
export function counted(n: number, one: string): string {
  return `${n.toLocaleString('en-US')} ${one}${n === 1 ? '' : 's'}`;
}

const KINDS: ReadonlyArray<[kind: StorageCategory, name: string]> = [
  ['attachment', 'Message files'],
  ['avatar', 'Avatars'],
  ['banner', 'Banners'],
  ['emoji', 'Custom emojis'],
  ['sticker', 'Stickers'],
  ['other', 'Other pictures'],
];

/** What lies on the disk, by kind: only what is there, and unused files have a place of their own. */
export function kindTexts(kinds: AdminStorage['onDisk']['kinds']): Array<[name: string, value: string]> {
  return KINDS.filter(([kind]) => kinds[kind].files > 0).map(([kind, name]) => [
    name,
    `${kinds[kind].files.toLocaleString('en-US')} · ${bytesText(kinds[kind].bytes)}`,
  ]);
}

/** The number on a button above the list. "All" is their sum: one server's or person's, if one is chosen. */
export function filesOfKind(counts: Record<StorageCategory, number>, kind: StorageCategory | 'all'): number {
  return kind === 'all' ? Object.values(counts).reduce((sum, n) => sum + n, 0) : counts[kind];
}

const MINUTE = 60_000;
const SPANS: ReadonlyArray<[ms: number, name: string]> = [
  [365 * 24 * 60 * MINUTE, 'year'],
  [30 * 24 * 60 * MINUTE, 'month'],
  [24 * 60 * MINUTE, 'day'],
  [60 * MINUTE, 'hour'],
  [MINUTE, 'minute'],
];

/** "5 minutes ago". A clock that runs ahead of the server's says "just now". */
export function agoText(at: string | number, now: number): string {
  const past = now - new Date(at).getTime();
  for (const [ms, name] of SPANS) {
    if (past >= ms) return `${counted(Math.floor(past / ms), name)} ago`;
  }
  return 'just now';
}

/** The line about the numbers' age. `undefined`: no answer yet. */
export function measuredText(measuredAt: string | null | undefined, now: number): string {
  if (measuredAt === undefined) return '';
  return measuredAt === null ? 'Not measured yet' : `Measured ${agoText(measuredAt, now)}`;
}

/** Behind the name: "@sam", or "12 members". */
export function whoText(row: StorageWeight): string | null {
  if (row.handle) return `@${row.handle.replace(/^@/, '')}`;
  return row.members === null || row.gone ? null : counted(row.members, 'member');
}

export function activityText(row: StorageWeight, now: number): string {
  return row.lastActiveAt ? `active ${agoText(row.lastActiveAt, now)}` : 'never active';
}

/** How long the bar is, in percent of the heaviest. Little is still to be seen, nothing isn't. */
export function barPercent(bytes: number, largest: number): number {
  if (bytes <= 0 || largest <= 0) return 0;
  return Math.min(100, Math.max(1, (bytes / largest) * 100));
}

/** The rows of all pages. While numbers change, a row can slip onto the next page: it is listed once. */
export function rowsOf(pages: readonly StorageWeights[]): StorageWeight[] {
  const byId = new Map<string, StorageWeight>();
  for (const page of pages) for (const row of page.rows) if (!byId.has(row.id)) byId.set(row.id, row);
  return [...byId.values()];
}

/**
 * Which pages to ask for. With "Show more" the last open one comes along again:
 * whoever left the front of the list meanwhile moved the others up, and the one
 * between the two pages would be in neither.
 */
export function pagesToAsk(open: number, what: 'all' | 'more'): number[] {
  const from = what === 'more' ? Math.max(1, open) : 1;
  const to = what === 'more' ? open + 1 : Math.max(1, open);
  return Array.from({ length: to - from + 1 }, (_, i) => from + i);
}

/** Whether these numbers are from a later measurement than the ones before. */
export function isNewer(measuredAt: string | null, before: string | null | undefined): boolean {
  if (before === undefined || measuredAt === null) return false;
  return before === null || Date.parse(measuredAt) > Date.parse(before);
}

export function hasMore(pages: readonly StorageWeights[]): boolean {
  const last = pages.at(-1);
  return !!last && last.rows.length > 0 && last.page * last.pageSize < last.total;
}

/**
 * Answers don't always come in the order of their questions. One counts only if
 * none to a later question was taken before it.
 */
export class AnswerOrder {
  private asked = 0;
  private taken = 0;

  /** Asks: keep the number for the answer. */
  ask(): number {
    return ++this.asked;
  }

  /** Whether to take the answer to this question. */
  take(question: number): boolean {
    if (question < this.taken) return false;
    this.taken = question;
    return true;
  }

  /** Whether nothing was asked since. */
  isLast(question: number): boolean {
    return question === this.asked;
  }
}
