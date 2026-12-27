/**
 * Admin > Storage: what is on the disk, and whose it is. The server measures the
 * disk in the background and answers with the last measurement, so each part
 * here loads by itself and shows what it has while a new one is under way:
 *   - Overview: all of it, what is unused, the kinds of files
 *   - Servers / Users: how much each has, and when it was last active
 *   - Files: each one, to look at, compress or delete
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApiError,
  type AdminStorage,
  type StorageCategory,
  type StorageItem,
  type StorageListing,
  type StorageMeasurement,
  type StorageWeight,
  type StorageWeights,
  type StorageWeightSort,
} from '@zekktris/client';
import { useAuth } from '../auth/AuthContext';
import { useToasts } from '../state/Toasts';
import { AdminTabHeader, StatCard } from './AdminUI';
import { AvatarImage } from '../lib/AvatarImage';
import { avatarColor, avatarInitials } from '../lib/avatar';
import { bytesText } from '../lib/transferProgress';
import { storageFileName, storageFileUrl } from '../lib/adminStorageName';
import {
  activityText,
  agoText,
  AnswerOrder,
  barPercent,
  counted,
  hasMore,
  isNewer,
  measuredText,
  pagesToAsk,
  rowsOf,
  WEIGHT_SORTS,
  whoText,
  type FileOwner,
} from '../lib/adminStorage';
import { Archive, RefreshCw, X as CloseIcon } from '../lib/icons';

/** Large enough for a finger, as small as before with a mouse. */
const TAP = 'min-h-11 mouse:min-h-0';
const FIELD = `${TAP} text-xs bg-bg-2 border border-line rounded-md px-2 py-1 text-ink-1 placeholder:text-ink-3`;
const BUTTON = `${TAP} text-xs px-3 py-1.5 rounded-md border border-line bg-bg-2 text-ink-1 hover:bg-bg-3 disabled:opacity-40 disabled:cursor-not-allowed`;

const reason = (e: unknown, otherwise: string) => (e instanceof ApiError ? e.message : otherwise);

/** Every answer also tells how old the numbers are: the parts report it here. */
interface Measuring {
  /** Before a question: keep the number for its answer. */
  ask: () => number;
  note: (question: number, answer: Partial<StorageMeasurement>) => void;
}

type Section = 'servers' | 'users' | 'files';
const SECTIONS: ReadonlyArray<{ id: Section; label: string }> = [
  { id: 'servers', label: 'Servers' },
  { id: 'users', label: 'Users' },
  { id: 'files', label: 'Files' },
];

/** How a list is looked at. Kept here, so that it is the same after a look at the files. */
interface View {
  sort: StorageWeightSort;
  q: string;
}
const FIRST_VIEW: View = { sort: 'largest', q: '' };

export function AdminStorageTab() {
  const { rest } = useAuth();
  const toasts = useToasts();
  const [section, setSection] = useState<Section>('servers');
  const [views, setViews] = useState({ servers: FIRST_VIEW, users: FIRST_VIEW });
  const [owner, setOwner] = useState<FileOwner | null>(null);
  const [status, setStatus] = useState<StorageMeasurement | null>(null);
  /** Goes up when the numbers have changed: every part then asks again. */
  const [version, setVersion] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [order] = useState(() => new AnswerOrder());
  const lastMeasured = useRef<string | null | undefined>(undefined);

  const changed = useCallback(() => setVersion((v) => v + 1), []);

  const measurement = useMemo<Measuring>(
    () => ({
      ask: () => order.ask(),
      note: (question, { measuredAt = null, measuring }) => {
        if (measuring === undefined || !order.take(question)) return;
        setNow(Date.now());
        setStatus({ measuredAt, measuring });
        if (isNewer(measuredAt, lastMeasured.current)) changed();
        else if (lastMeasured.current !== undefined) return;
        lastMeasured.current = measuredAt;
      },
    }),
    [order, changed],
  );

  // "5 minutes ago" grows older by itself.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);

  const measuring = status?.measuring === true;
  useEffect(() => {
    if (!measuring) return;
    let waiting = false;
    const t = setInterval(() => {
      if (waiting) return;
      waiting = true;
      const question = measurement.ask();
      rest
        .adminStorageWeights({ of: 'servers' })
        .then((r) => measurement.note(question, r))
        // The next one may do better.
        .catch(() => undefined)
        .finally(() => {
          waiting = false;
        });
    }, 3000);
    return () => clearInterval(t);
  }, [measuring, measurement, rest]);

  function measureAgain() {
    // What was asked before this doesn't know of it yet.
    order.take(order.ask());
    const say = (measuring: boolean) => setStatus((s) => ({ measuredAt: s?.measuredAt ?? null, measuring }));
    say(true);
    rest.adminMeasureStorage().then(
      () => say(true),
      (e) => {
        say(false);
        toasts.push(reason(e, 'Could not start measuring'), 'error');
      },
    );
  }

  return (
    <div className="space-y-4 max-w-3xl">
      <AdminTabHeader icon={Archive} title="Storage" subtitle="What servers and people keep on the disk." />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3" aria-live="polite">
        <span>{measuredText(status?.measuredAt, now)}</span>
        {measuring ? (
          <span className={`${TAP} inline-flex items-center gap-1.5 py-1.5 text-ink-2`}>
            <RefreshCw size={12} className="animate-spin" />
            Measuring…
          </span>
        ) : (
          status && (
            <button type="button" onClick={measureAgain} className={`${TAP} py-1.5 text-accent hover:underline`}>
              Measure again
            </button>
          )
        )}
      </div>
      <Overview measurement={measurement} version={version} first={status?.measuredAt === null} />

      <div className="flex gap-1 p-1 rounded-lg bg-bg-2 border border-line" role="group" aria-label="What to list">
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            type="button"
            aria-pressed={section === s.id}
            onClick={() => setSection(s.id)}
            className={`${TAP} flex-1 px-3 py-1.5 rounded-md text-sm font-medium transition-colors ${
              section === s.id ? 'bg-accent text-white' : 'text-ink-2 hover:text-ink-1'
            }`}
          >
            {s.label}
          </button>
        ))}
      </div>

      {section === 'files' ? (
        <StorageItemsManager
          owner={owner}
          onOwner={setOwner}
          measurement={measurement}
          version={version}
          first={status?.measuredAt === null}
          onChanged={changed}
          now={now}
        />
      ) : (
        <Weights
          // Its own for each: nothing of the servers may show among the people.
          key={section}
          of={section}
          view={views[section]}
          onView={(view) => setViews((v) => ({ ...v, [section]: view }))}
          onPick={(row) => {
            setOwner({ of: section, id: row.id, name: row.name });
            setSection('files');
          }}
          measurement={measurement}
          version={version}
          now={now}
        />
      )}
    </div>
  );
}

const FIRST_TIME = 'The files are being measured for the first time. This can take a few minutes.';

// ── Overview ──────────────────────────────────────────────────────────────

function Overview({ measurement, version, first }: { measurement: Measuring; version: number; first: boolean }) {
  const { rest } = useAuth();
  const [storage, setStorage] = useState<AdminStorage | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const question = measurement.ask();
    rest
      .adminStorage()
      .then((r) => {
        if (cancelled) return;
        measurement.note(question, r);
        setStorage(r.storage);
        setError(null);
      })
      .catch((e) => {
        if (!cancelled) setError(reason(e, 'Failed to load storage'));
      });
    return () => {
      cancelled = true;
    };
  }, [rest, measurement, version]);

  if (!storage) {
    if (error) return <p className="text-sm text-red-400">{error}</p>;
    return <p className="text-sm text-ink-3">{first ? FIRST_TIME : 'Loading…'}</p>;
  }

  const { onDisk, attachments } = storage;
  const kinds: Array<[name: string, value: string]> = [
    ['Message files', `${attachments.count.toLocaleString()} · ${bytesText(attachments.totalBytes)}`],
    ['Avatars', storage.avatars.count.toLocaleString()],
    ['Banners', storage.banners.count.toLocaleString()],
    ['Custom emojis', storage.emojis.count.toLocaleString()],
    ['Stickers', storage.stickers.count.toLocaleString()],
  ];
  return (
    <section className="space-y-3" aria-label="Overview">
      <div className="grid grid-cols-2 gap-3">
        <StatCard label="On the disk" value={bytesText(onDisk.totalBytes)} subtle={counted(onDisk.totalCount, 'file')} />
        <StatCard
          label="Unused"
          value={bytesText(onDisk.unusedBytes)}
          subtle={`${counted(onDisk.unusedCount, 'file')} to clean up`}
        />
      </div>
      <ul className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-ink-3">
        {kinds.map(([name, value]) => (
          <li key={name}>
            {name} <span className="text-ink-1 tabular-nums">{value}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ── Servers and users ─────────────────────────────────────────────────────

function Weights({
  of,
  view,
  onView,
  onPick,
  measurement,
  version,
  now,
}: {
  of: 'servers' | 'users';
  view: View;
  onView: (view: View) => void;
  onPick: (row: StorageWeight) => void;
  measurement: Measuring;
  version: number;
  now: number;
}) {
  const { rest } = useAuth();
  const { sort, q } = view;
  const key = `${sort} ${q}`;
  const [typed, setTyped] = useState(q);
  /** The pages so far, and what they answer. */
  const [shown, setShown] = useState<{ key: string; pages: StorageWeights[] }>({ key, pages: [] });
  const [loading, setLoading] = useState<'all' | 'more' | null>('all');
  const [error, setError] = useState<string | null>(null);
  const [order] = useState(() => new AnswerOrder());
  // For the effect below, which must not run again because a page was added.
  const shownNow = useRef(shown);
  shownNow.current = shown;

  // Not a question for every letter.
  useEffect(() => {
    const next = typed.trim();
    if (next === q) return;
    const t = setTimeout(() => onView({ sort, q: next }), 250);
    return () => clearTimeout(t);
    // onView is a new function each time and always does the same.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [typed, q, sort]);

  const load = useCallback(
    (what: 'all' | 'more') => {
      const before = shownNow.current.key === key ? shownNow.current.pages : [];
      // With new numbers all pages that are open are asked for again.
      const wanted = pagesToAsk(before.length, what);
      const mine = order.ask();
      const question = measurement.ask();
      setLoading(what);
      setError(null);
      Promise.all(wanted.map((page) => rest.adminStorageWeights({ of, sort, q: q || undefined, page })))
        .then((answers) => {
          measurement.note(question, answers[0]!);
          if (order.isLast(mine)) setShown({ key, pages: [...before.slice(0, wanted[0]! - 1), ...answers] });
        })
        .catch((e) => {
          if (order.isLast(mine)) setError(reason(e, 'Failed to load the list'));
        })
        .finally(() => {
          if (order.isLast(mine)) setLoading(null);
        });
    },
    [rest, measurement, order, of, sort, q, key],
  );

  useEffect(() => load('all'), [load, version]);

  const rows = useMemo(() => rowsOf(shown.pages), [shown]);
  const top = shown.pages[0];
  const one = of === 'servers' ? 'server' : 'user';

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="search"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder={of === 'servers' ? 'Search servers…' : 'Search people…'}
          aria-label={of === 'servers' ? 'Search servers' : 'Search people'}
          className={`${FIELD} flex-1 min-w-[10rem]`}
        />
        <select
          value={sort}
          onChange={(e) => onView({ sort: e.target.value as StorageWeightSort, q })}
          aria-label="Sort"
          className={FIELD}
        >
          {WEIGHT_SORTS.map((s) => (
            <option key={s.value} value={s.value}>
              {s.label}
            </option>
          ))}
        </select>
      </div>

      {top && (
        <p className="text-sm text-ink-2">
          <span className="font-semibold text-ink-1">{counted(top.total, one)}</span>
          {top.measuredAt && ` · ${bytesText(top.bytes)} · ${counted(top.files, 'file')}`}
        </p>
      )}

      {error && (
        <p className="text-sm text-red-400">
          {error}{' '}
          <button type="button" onClick={() => load('all')} className={`${TAP} underline`}>
            Try again
          </button>
        </p>
      )}

      {!top ? (
        !error && <p className="text-sm text-ink-3">Loading…</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-ink-3">{q ? `No ${one} fits “${q}”.` : `No ${one}s yet.`}</p>
      ) : (
        <ul
          className={`rounded-md border border-line divide-y divide-line overflow-hidden ${
            shown.key === key ? '' : 'opacity-60'
          }`}
        >
          {rows.map((row) => (
            <WeightRow
              key={row.id}
              row={row}
              of={of}
              largest={top.largestBytes}
              measured={top.measuredAt !== null}
              now={now}
              onPick={onPick}
            />
          ))}
        </ul>
      )}

      {hasMore(shown.pages) && shown.key === key && (
        <div className="text-center">
          <button type="button" onClick={() => load('more')} disabled={loading !== null} className={BUTTON}>
            {loading === 'more' ? 'Loading…' : 'Show more'}
          </button>
        </div>
      )}

      <p className="text-xs text-ink-3 leading-relaxed">
        A file sent in a server counts for the server and for the person who sent it, so the two lists add up to more than
        what is on the disk. Files in direct chats count only for the person.
      </p>
    </section>
  );
}

function WeightRow({
  row,
  of,
  largest,
  measured,
  now,
  onPick,
}: {
  row: StorageWeight;
  of: 'servers' | 'users';
  largest: number;
  /** Before the first measurement nobody knows, and 0 would be wrong. */
  measured: boolean;
  now: number;
  onPick: (row: StorageWeight) => void;
}) {
  const who = whoText(row);
  const round = of === 'servers' ? 'rounded-xl' : 'rounded-full';
  return (
    <li>
      <button
        type="button"
        onClick={() => onPick(row)}
        title="Show the files"
        className="w-full min-h-11 px-3 py-2.5 flex items-center gap-3 text-left bg-bg-2/40 hover:bg-bg-3/50 transition-colors"
      >
        <span
          className={`relative shrink-0 w-10 h-10 grid place-items-center overflow-hidden text-xs font-semibold ${round} ${avatarColor(row.id)}`}
          aria-hidden
        >
          {avatarInitials(row.name)}
          <AvatarImage src={row.imageUrl} className={`absolute inset-0 w-full h-full object-cover ${round}`} />
        </span>
        <span className="flex-1 min-w-0">
          <span className="flex items-baseline gap-2">
            <span className={`min-w-0 truncate text-sm font-medium ${row.gone ? 'text-ink-3' : 'text-ink-1'}`}>
              {row.name}
            </span>
            {who && <span className="min-w-0 shrink-[2] truncate text-xs text-ink-3">{who}</span>}
            {row.isBot && (
              <span className="shrink-0 self-center px-1 rounded bg-bg-3 text-[10px] font-semibold text-ink-2">BOT</span>
            )}
            <span className="ml-auto shrink-0 pl-1 text-sm font-semibold text-ink-1 tabular-nums">
              {measured ? bytesText(row.bytes) : '…'}
            </span>
          </span>
          <span className="block mt-1.5 h-1.5 rounded-full bg-bg-3 overflow-hidden" aria-hidden>
            <span className="block h-full rounded-full bg-accent" style={{ width: `${barPercent(row.bytes, largest)}%` }} />
          </span>
          <span className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-ink-3">
            {measured && <span>{counted(row.files, 'file')}</span>}
            {!row.gone && (
              <>
                <span title={row.lastActiveAt ? new Date(row.lastActiveAt).toLocaleString() : undefined}>
                  {activityText(row, now)}
                </span>
                {/* Counted together with the files. */}
                {measured && <span>{counted(row.messages30d, 'message')} in 30 days</span>}
              </>
            )}
          </span>
        </span>
      </button>
    </li>
  );
}

// ── Files ─────────────────────────────────────────────────────────────────
//
// Lists every on-disk attachment with its size and whether it's still
// referenced. Lets the operator delete individual files and clear all
// unused ones in one sweep.

const CAT_LABELS: Record<StorageCategory, string> = {
  attachment: 'Attachments',
  avatar: 'Avatars',
  banner: 'Banners',
  emoji: 'Emoji',
  sticker: 'Stickers',
  other: 'Other',
  unused: 'Unused',
};
const CAT_ORDER: Array<StorageCategory | 'all'> = [
  'all', 'attachment', 'avatar', 'banner', 'emoji', 'sticker', 'other', 'unused',
];
const IMG_FORMATS = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'svg'];
const VIDEO_FORMATS = ['mp4', 'webm', 'mov', 'm4v', 'ogv'];
const AUDIO_FORMATS = ['mp3', 'ogg', 'wav', 'm4a', 'flac', 'aac', 'opus'];

function StorageItemsManager({
  owner,
  onOwner,
  measurement,
  version,
  first,
  onChanged,
  now,
}: {
  /** Only the files of this server or person. */
  owner: FileOwner | null;
  onOwner: (owner: FileOwner | null) => void;
  measurement: Measuring;
  version: number;
  first: boolean;
  /** Files went away or got smaller. */
  onChanged: () => void;
  now: number;
}) {
  const { rest } = useAuth();
  const toasts = useToasts();
  const [category, setCategory] = useState<StorageCategory | 'all'>('all');
  const [sort, setSort] = useState<'size' | 'smallest' | 'recent'>('size');
  const [guilds, setGuilds] = useState<{ id: string; name: string }[]>([]);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [q, setQ] = useState('');
  const [qInput, setQInput] = useState('');
  const [listing, setListing] = useState<StorageListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<Set<string>>(new Set());
  const [sweeping, setSweeping] = useState(false);
  const guildId = owner?.of === 'servers' ? owner.id : undefined;
  const userId = owner?.of === 'users' ? owner.id : undefined;

  // Debounce the filter input so we don't fire a request per keystroke.
  useEffect(() => {
    if (qInput.trim() === q) return;
    const t = setTimeout(() => {
      setQ(qInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(t);
  }, [qInput, q]);

  // Load the server list once for the "filter by server" dropdown.
  useEffect(() => {
    let cancelled = false;
    rest
      .adminListGuilds({ limit: 200 })
      .then((r) => {
        if (!cancelled) {
          setGuilds(
            r.guilds
              .map((g) => ({ id: g.id, name: g.name }))
              .sort((a, b) => a.name.localeCompare(b.name)),
          );
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rest]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const question = measurement.ask();
    rest
      .adminStorageItems({ page, category, sort, q: q || undefined, guildId, userId })
      .then((r) => {
        if (cancelled) return;
        measurement.note(question, r);
        setListing(r);
        setError(null);
        // The last file of the last page was deleted.
        if (r.items.length === 0 && r.total > 0 && page > 1) setPage(Math.ceil(r.total / r.pageSize));
      })
      .catch((e) => {
        if (!cancelled) setError(reason(e, 'Failed to load files'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [page, category, sort, q, guildId, userId, version, measurement, rest]);

  async function remove(item: StorageItem) {
    const label = item.filename ? `"${storageFileName(item.filename)}"` : `item ${item.id}`;
    const warn = item.referenced
      ? `\n\nThis file is STILL IN USE — deleting it will break wherever it's shown.`
      : '';
    if (!window.confirm(`Delete ${label} from disk?${warn}`)) return;
    setBusy((s) => new Set(s).add(item.id));
    try {
      await rest.adminDeleteStorageItem(item.id, !item.referenced);
      toasts.push('File deleted', 'success');
      onChanged();
    } catch (e) {
      toasts.push(reason(e, 'Delete failed'), 'error');
      // It came into use since: show that.
      if (e instanceof ApiError && e.status === 409) onChanged();
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        n.delete(item.id);
        return n;
      });
    }
  }

  async function compress(item: StorageItem) {
    setBusy((s) => new Set(s).add(item.id));
    try {
      const r = await rest.adminCompressStorageItem(item.id);
      if (r.changed) {
        const saved = r.beforeBytes - r.afterBytes;
        toasts.push(
          `Compressed — saved ${bytesText(saved)} (${bytesText(r.beforeBytes)} → ${bytesText(r.afterBytes)})`,
          'success',
        );
        onChanged();
      } else {
        toasts.push('Already as small as it gets — no change', 'info');
      }
    } catch (e) {
      toasts.push(reason(e, 'Compression failed'), 'error');
    } finally {
      setBusy((s) => {
        const n = new Set(s);
        n.delete(item.id);
        return n;
      });
    }
  }

  async function cleanUnused() {
    if (!listing || listing.unusedCount === 0) return;
    if (
      !window.confirm(
        `Delete all ${listing.unusedCount} unused file${listing.unusedCount === 1 ? '' : 's'} (${bytesText(listing.unusedBytes)})? Only files older than the 1-hour grace window are removed.`,
      )
    )
      return;
    setSweeping(true);
    try {
      const r = await rest.adminStorageGc();
      toasts.push(`Removed ${r.deleted} unused file${r.deleted === 1 ? '' : 's'}`, 'success');
      setPage(1);
      onChanged();
    } catch (e) {
      toasts.push(reason(e, 'Cleanup failed'), 'error');
    } finally {
      setSweeping(false);
    }
  }

  function pickOwner(next: FileOwner | null) {
    onOwner(next);
    setPage(1);
  }

  const totalPages = listing ? Math.max(1, Math.ceil(listing.total / listing.pageSize)) : 1;

  return (
    <section className="space-y-3">
      {owner && (
        <div className="flex">
          <span className="inline-flex items-center max-w-full rounded-full border border-accent/40 bg-accent/15 pl-3 text-xs text-ink-1">
            <span className="truncate">Files of {owner.name}</span>
            <button
              type="button"
              onClick={() => pickOwner(null)}
              title="Show all files"
              aria-label="Show all files"
              className="shrink-0 grid place-items-center w-11 h-11 mouse:w-7 mouse:h-7 rounded-full text-ink-2 hover:text-ink-1"
            >
              <CloseIcon size={12} />
            </button>
          </span>
        </div>
      )}

      {/* Category tabs */}
      <div className="flex flex-wrap gap-1.5">
        {CAT_ORDER.map((c) => {
          const count =
            c === 'all'
              ? listing?.totalCount
              : listing?.categoryCounts[c as StorageCategory];
          const active = category === c;
          return (
            <button
              key={c}
              type="button"
              onClick={() => {
                setCategory(c);
                setPage(1);
              }}
              className={`${TAP} text-xs px-2.5 py-1 rounded-md border transition-colors ${
                active
                  ? 'bg-accent/15 border-accent/40 text-ink-1'
                  : 'bg-bg-2 border-line text-ink-2 hover:bg-bg-3'
              }`}
            >
              {c === 'all' ? 'All' : CAT_LABELS[c as StorageCategory]}
              {typeof count === 'number' && (
                <span className="ml-1 text-ink-3">{count}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* Toolbar: totals + sort + cleanup */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div className="text-sm text-ink-2">
          {listing ? (
            <>
              <span className="font-semibold text-ink-1">{listing.total.toLocaleString()}</span>{' '}
              shown ·{' '}
              {owner
                ? bytesText(listing.filteredBytes)
                : `${bytesText(listing.totalBytes)} total`}
              {!owner && listing.unusedCount > 0 && (
                <span className="text-ink-3">
                  {' '}· <span className="text-amber-400">{listing.unusedCount} unused</span> (
                  {bytesText(listing.unusedBytes)})
                </span>
              )}
            </>
          ) : (
            'Loading…'
          )}
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          <select
            value={guildId ?? ''}
            onChange={(e) => {
              const guild = guilds.find((g) => g.id === e.target.value);
              pickOwner(guild ? { of: 'servers', ...guild } : null);
            }}
            aria-label="Server"
            className={`${FIELD} max-w-[12rem]`}
          >
            <option value="">All servers</option>
            {/* One that is deleted, or beyond the first 200. */}
            {guildId && !guilds.some((g) => g.id === guildId) && <option value={guildId}>{owner?.name}</option>}
            {guilds.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
          <input
            type="text"
            value={qInput}
            onChange={(e) => setQInput(e.target.value)}
            placeholder="Filter by filename…"
            aria-label="Filter by filename"
            className={`${FIELD} w-44`}
          />
          <select
            value={sort}
            onChange={(e) => {
              setSort(e.target.value as typeof sort);
              setPage(1);
            }}
            aria-label="Sort"
            className={FIELD}
          >
            <option value="size">Largest first</option>
            <option value="smallest">Smallest first</option>
            <option value="recent">Newest first</option>
          </select>
          <button
            type="button"
            onClick={() => void cleanUnused()}
            disabled={sweeping || !listing || listing.unusedCount === 0}
            className={BUTTON}
          >
            {sweeping ? 'Cleaning…' : 'Clean up unused'}
          </button>
        </div>
      </div>

      {error ? (
        <p className="text-sm text-red-400">{error}</p>
      ) : !listing ? (
        <p className="text-sm text-ink-3">{first ? FIRST_TIME : 'Loading files…'}</p>
      ) : listing.items.length === 0 ? (
        <p className="text-sm text-ink-3">No files here.</p>
      ) : (
        <ul
          className={`rounded-md border border-line divide-y divide-line overflow-hidden ${loading ? 'opacity-60' : ''}`}
        >
          {listing.items.map((item) => {
            // filename is "<key>/<name>" for newer uploads: show the name,
            // build the URL from all of it (lib/adminStorageName).
            const name = item.filename ? storageFileName(item.filename) : null;
            const viewUrl = item.filename ? storageFileUrl(item.id, item.filename) : null;
            return (
              <li
                key={item.id}
                className="px-3 py-2 bg-bg-2/40 text-sm"
              >
                <div
                  onClick={
                    viewUrl
                      ? () => setExpandedId((cur) => (cur === item.id ? null : item.id))
                      : undefined
                  }
                  title={
                    viewUrl
                      ? expandedId === item.id
                        ? 'Click to collapse'
                        : 'Click to preview'
                      : undefined
                  }
                  className={viewUrl ? 'cursor-pointer' : ''}
                >
                  <div className="flex items-center gap-2">
                  <span
                    className="flex-1 min-w-0 truncate text-ink-1"
                    title={name ?? item.id}
                  >
                    {/* The server keeps to itself what somebody sent in a direct chat. */}
                    {name ?? <span className="text-ink-3">{userId ? 'File from a direct chat' : '(unnamed)'}</span>}
                  </span>
                  {item.compressed === false && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void compress(item);
                      }}
                      disabled={busy.has(item.id)}
                      className="min-h-11 mouse:min-h-0 shrink-0 text-xs px-2 py-1 rounded border border-line text-ink-2 hover:bg-bg-3 hover:text-ink-1 disabled:opacity-40"
                      title="Re-compress this image on the server to reclaim space"
                    >
                      {busy.has(item.id) ? '…' : 'Compress'}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void remove(item);
                    }}
                    disabled={busy.has(item.id)}
                    className="min-h-11 mouse:min-h-0 shrink-0 text-xs px-2 py-1 rounded border border-red-500/30 text-red-300 hover:bg-red-500/10 disabled:opacity-40"
                  >
                    {busy.has(item.id) ? '…' : 'Delete'}
                  </button>
                </div>
                <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
                  <span
                    className={`px-1.5 py-0.5 rounded ${item.referenced ? 'bg-bg-3 text-ink-3' : 'bg-amber-500/15 text-amber-400'}`}
                  >
                    {CAT_LABELS[item.category]}
                  </span>
                  {item.referenced && (
                    <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-400">
                      In use
                    </span>
                  )}
                  {item.format && <span className="uppercase">{item.format}</span>}
                  <span className="tabular-nums text-ink-2">{bytesText(item.sizeBytes)}</span>
                  <span
                    className="tabular-nums"
                    title={new Date(item.mtimeMs).toLocaleString()}
                  >
                    {agoText(item.mtimeMs, now)}
                  </span>
                </div>
                </div>
                {viewUrl && expandedId === item.id && (
                  <div className="mt-2" onClick={(e) => e.stopPropagation()}>
                    {IMG_FORMATS.includes(item.format ?? '') ? (
                      <img
                        src={viewUrl}
                        alt={name ?? ''}
                        loading="lazy"
                        className="max-h-80 max-w-full rounded-lg border border-line object-contain bg-bg-0"
                      />
                    ) : VIDEO_FORMATS.includes(item.format ?? '') ? (
                      <video
                        src={viewUrl}
                        controls
                        className="max-h-80 max-w-full rounded-lg border border-line bg-black"
                      />
                    ) : AUDIO_FORMATS.includes(item.format ?? '') ? (
                      <audio src={viewUrl} controls className="w-full" />
                    ) : (
                      <div className="text-xs text-ink-3">
                        No inline preview for {item.format ? `.${item.format}` : 'this file type'}.
                      </div>
                    )}
                    <div className="mt-1">
                      <a
                        href={viewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-xs text-ink-3 hover:text-accent"
                      >
                        Open original ↗
                      </a>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {/* Pagination */}
      {listing && listing.total > listing.pageSize && (
        <div className="flex items-center justify-center gap-3 text-sm">
          <button
            type="button"
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            disabled={page <= 1 || loading}
            className={BUTTON}
          >
            Prev
          </button>
          <span className="text-ink-3">
            Page {page} of {totalPages}
          </span>
          <button
            type="button"
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            disabled={page >= totalPages || loading}
            className={BUTTON}
          >
            Next
          </button>
        </div>
      )}
    </section>
  );
}
