import { afterEach, describe, expect, it, vi } from 'vitest';
import { RestClient, type StorageWeight, type StorageWeights } from '@zekktris/client';
import {
  activityText,
  agoText,
  AnswerOrder,
  barPercent,
  counted,
  filesOfKind,
  hasMore,
  isNewer,
  measuredText,
  pagesToAsk,
  rowsOf,
  whoText,
  kindTexts,
} from '../src/lib/adminStorage';

const NOW = Date.parse('2026-12-27T12:00:00Z');
const before = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

const row = (over: Partial<StorageWeight> = {}): StorageWeight => ({
  id: '1',
  name: 'Sam',
  handle: null,
  imageUrl: null,
  members: null,
  bytes: 0,
  files: 0,
  lastActiveAt: null,
  messages30d: 0,
  gone: false,
  ...over,
});

const page = (n: number, ids: string[], total: number): StorageWeights => ({
  of: 'servers',
  sort: 'largest',
  page: n,
  pageSize: 2,
  total,
  bytes: 0,
  files: 0,
  largestBytes: 0,
  measuredAt: null,
  measuring: false,
  rows: ids.map((id) => row({ id, name: `page ${n}` })),
});

describe('the overview', () => {
  const none = { bytes: 0, files: 0 };
  const kinds = { attachment: none, avatar: none, banner: none, emoji: none, sticker: none, other: none, unused: none };

  it('names the kinds that are there, with number and weight', () => {
    expect(
      kindTexts({ ...kinds, sticker: { bytes: 2048, files: 1 }, attachment: { bytes: 5 * 1024 * 1024, files: 1204 } }),
    ).toEqual([
      ['Message files', '1,204 · 5.0 MB'],
      ['Stickers', '1 · 2 KB'],
    ]);
  });

  it('leaves unused files to their own number', () => {
    expect(kindTexts({ ...kinds, unused: { bytes: 900, files: 3 } })).toEqual([]);
  });
});

describe('the buttons above the list', () => {
  it('say the number of a kind, and "All" their sum', () => {
    const counts = { attachment: 4, avatar: 1, banner: 0, emoji: 0, sticker: 0, other: 2, unused: 3 };
    expect(filesOfKind(counts, 'attachment')).toBe(4);
    expect(filesOfKind(counts, 'banner')).toBe(0);
    expect(filesOfKind(counts, 'all')).toBe(10);
  });
});

describe('texts', () => {
  it('counts one and many', () => {
    expect(counted(0, 'file')).toBe('0 files');
    expect(counted(1, 'file')).toBe('1 file');
    expect(counted(1204, 'file')).toBe('1,204 files');
  });

  it('says how long ago something was', () => {
    expect(agoText(before(0.5), NOW)).toBe('just now');
    expect(agoText(before(1), NOW)).toBe('1 minute ago');
    expect(agoText(before(59.9), NOW)).toBe('59 minutes ago');
    expect(agoText(before(120), NOW)).toBe('2 hours ago');
    expect(agoText(before(60 * 24 * 3), NOW)).toBe('3 days ago');
    expect(agoText(before(60 * 24 * 65), NOW)).toBe('2 months ago');
    expect(agoText(before(60 * 24 * 800), NOW)).toBe('2 years ago');
    // The server's clock is ahead.
    expect(agoText(before(-5), NOW)).toBe('just now');
  });

  it('says how old the numbers are', () => {
    expect(measuredText(undefined, NOW)).toBe('');
    expect(measuredText(null, NOW)).toBe('Not measured yet');
    expect(measuredText(before(5), NOW)).toBe('Measured 5 minutes ago');
  });

  it('tells people from servers', () => {
    expect(whoText(row({ handle: 'sam' }))).toBe('@sam');
    expect(whoText(row({ handle: '@sam' }))).toBe('@sam');
    expect(whoText(row({ members: 1 }))).toBe('1 member');
    expect(whoText(row({ members: 0, gone: true }))).toBeNull();
    expect(whoText(row())).toBeNull();
  });

  it('says when somebody was active', () => {
    expect(activityText(row({ lastActiveAt: before(120) }), NOW)).toBe('active 2 hours ago');
    expect(activityText(row(), NOW)).toBe('never active');
  });
});

describe('barPercent', () => {
  it('measures against the heaviest', () => {
    expect(barPercent(50, 200)).toBe(25);
    expect(barPercent(200, 200)).toBe(100);
    // It grew since the heaviest was found.
    expect(barPercent(300, 200)).toBe(100);
  });

  it('shows a little of something, and nothing of nothing', () => {
    expect(barPercent(1, 1e9)).toBe(1);
    expect(barPercent(0, 1e9)).toBe(0);
    expect(barPercent(0, 0)).toBe(0);
  });
});

describe('pages', () => {
  it('lists a row once that slipped onto the next page', () => {
    const rows = rowsOf([page(1, ['a', 'b'], 4), page(2, ['b', 'c'], 4)]);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c']);
    expect(rows[1]!.name).toBe('page 1');
  });

  it('knows whether there are more', () => {
    expect(hasMore([])).toBe(false);
    expect(hasMore([page(1, ['a', 'b'], 3)])).toBe(true);
    expect(hasMore([page(1, ['a', 'b'], 3), page(2, ['c'], 3)])).toBe(false);
    expect(hasMore([page(1, ['a', 'b'], 2)])).toBe(false);
    // An empty page would be asked for again and again.
    expect(hasMore([page(1, [], 3)])).toBe(false);
  });
});

describe('pagesToAsk', () => {
  it('asks for all open pages again, at least the first', () => {
    expect(pagesToAsk(0, 'all')).toEqual([1]);
    expect(pagesToAsk(3, 'all')).toEqual([1, 2, 3]);
  });

  it('leaves nobody out who moved up between two pages', () => {
    // The first page was "a", "b". Then "a" went to the end.
    const now = ['b', 'c', 'd', 'a'];
    const answers = pagesToAsk(1, 'more').map((n) => page(n, now.slice((n - 1) * 2, n * 2), 4));
    expect(rowsOf(answers).map((r) => r.id)).toEqual(now);
    expect(pagesToAsk(4, 'more')).toEqual([4, 5]);
  });
});

describe('isNewer', () => {
  it('is so for later numbers only, or a page would load forever between two servers', () => {
    expect(isNewer(before(1), before(5))).toBe(true);
    expect(isNewer(before(5), before(1))).toBe(false);
    expect(isNewer(before(5), before(5))).toBe(false);
    expect(isNewer(before(5), null)).toBe(true);
    // The first answer is what the page has loaded already.
    expect(isNewer(before(5), undefined)).toBe(false);
    expect(isNewer(null, null)).toBe(false);
  });
});

describe('AnswerOrder', () => {
  it('does not let a late answer replace a newer one', () => {
    const order = new AnswerOrder();
    const first = order.ask();
    const second = order.ask();
    expect(order.take(second)).toBe(true);
    expect(order.take(first)).toBe(false);
    expect(order.take(order.ask())).toBe(true);
  });

  it('takes answers that come in order', () => {
    const order = new AnswerOrder();
    const first = order.ask();
    const second = order.ask();
    expect(order.take(first)).toBe(true);
    expect(order.take(second)).toBe(true);
  });

  it('knows the last question', () => {
    const order = new AnswerOrder();
    const first = order.ask();
    expect(order.isLast(first)).toBe(true);
    const second = order.ask();
    expect(order.isLast(first)).toBe(false);
    expect(order.isLast(second)).toBe(true);
  });
});

describe('what is asked of the server', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks as agreed', async () => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { method: string }) => {
      asked.push(`${init.method} ${url.replace('https://example.test/api', '')}`);
      return new Response('{}', { status: 200 });
    });
    const rest = new RestClient({ baseUrl: 'https://example.test/api', getToken: () => 't' });
    await rest.adminStorageWeights({ of: 'users', sort: 'quiet', q: 'a&b', page: 2 });
    await rest.adminMeasureStorage();
    await rest.adminStorageItems({ sort: 'smallest', userId: '7' });
    await rest.adminDeleteStorageItem('8', true);
    await rest.adminDeleteStorageItem('9');
    expect(asked).toEqual([
      'GET /admin/storage/weights?of=users&sort=quiet&q=a%26b&page=2',
      'POST /admin/storage/measure',
      'GET /admin/storage/items?sort=smallest&userId=7',
      'DELETE /admin/storage/items/8?unused=1',
      'DELETE /admin/storage/items/9',
    ]);
  });
});
