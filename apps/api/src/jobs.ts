/**
 * What the server does without being asked, each job under a name.
 *
 * A job runs in one place only. RUST_JOBS names those that are left to zk-server
 * (rust/crates/zk-app/src/jobs.rs, the same names) for as long as there is one.
 * One that runs nowhere is the danger, so each writes down when it last ran
 * (`zekktris:jobs` in Redis).
 *
 * All of them may run twice at the same time without harm: rows are claimed, looked
 * at again under their lock, or can be deleted only once. One that fails is
 * logged and comes again; it never ends the process.
 */
import { isLeftToRust, noteJob } from './cluster';
import { env } from './env';
import { log } from './log';
import { leaderInterval, leaderTimeout } from './lib/leaderTimers';
import { purgeExpiredSessions } from './auth/sessions';
import { refreshDiscoverableMemberCounts } from './services/discovery';
import { sweepExpiredDmMessages } from './services/dms';
import { sweepInactiveAccounts } from './services/inactivitySweep';
import { pruneDeadInvites } from './services/invites';
import { sweepPets } from './services/pets';
import { sweepStreakWarnings } from './services/streaks';
import { deleteUnanswered, endLinksOfBots, sweepParentLinksByAge } from './services/supervisionAgeSweep';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

export interface Job {
  name: string;
  /** How often. Without it: once after the start. */
  every?: number;
  /** The first time so long after the start, when the server has warmed up.
   *  Without it: after `every`. */
  first?: number;
  /** The setting that has switched it off. */
  off?: string | false;
  run: () => Promise<void>;
}

let stopping = false;

/** Said only if something was done. */
const said = (what: string, count: number) => {
  if (count > 0) log.info(what, { count });
};

export const jobs: readonly Job[] = [
  {
    // Devices signed out, passwords changed: such rows would stay forever. Also
    // where inactive accounts are never deleted (INACTIVITY_TTL_DAYS=0).
    name: 'sessions',
    every: env.INACTIVITY_SWEEP_INTERVAL_HOURS * HOUR,
    first: 5 * MINUTE,
    run: async () => said('expired sessions purged', await purgeExpiredSessions()),
  },
  {
    name: 'push-endpoints',
    every: env.INACTIVITY_SWEEP_INTERVAL_HOURS * HOUR,
    first: 5 * MINUTE,
    run: async () => {
      const { purgeDroppedPushEndpoints } = await import('./services/push');
      said('dropped push endpoints purged', await purgeDroppedPushEndpoints());
    },
  },
  {
    // Accounts nobody has used for INACTIVITY_TTL_DAYS.
    name: 'inactive-accounts',
    every: env.INACTIVITY_SWEEP_INTERVAL_HOURS * HOUR,
    first: 5 * MINUTE,
    off: env.INACTIVITY_TTL_DAYS <= 0 && 'INACTIVITY_TTL_DAYS=0',
    run: async () => void (await sweepInactiveAccounts()),
  },
  {
    // Messages whose time is over, with their MESSAGE_DELETE. Timers go down to
    // 1 s, and installed apps that don't hide such a message themselves show it
    // until that arrives (whoever loads it anew doesn't see it any more). One look
    // at a small index when there is nothing; at most 10 times 500 rows at once.
    name: 'disappearing-messages',
    every: 10 * SECOND,
    run: async () => void (await sweepExpiredDmMessages()),
  },
  {
    // "Your streak ends soon", once a day in each chat where it does, in the hours
    // before midnight UTC. Also soon after the start: with many restarts a whole
    // day could be missed otherwise.
    name: 'streak-warnings',
    every: 30 * MINUTE,
    first: 30 * SECOND,
    off: !env.STREAK_WARN_ENABLED && 'STREAK_WARN_ENABLED=false',
    run: async () => {
      if (new Date().getUTCHours() < 24 - env.STREAK_WARN_HOURS_BEFORE) return;
      said('streak warnings sent', await sweepStreakWarnings());
    },
  },
  {
    // Invitations to adopt run out, pets that missed a whole UTC day fall asleep,
    // those still asleep two days later run away, and after midnight and 18:00 UTC
    // each pet whose mood or tasks changed with the clock tells the apps.
    name: 'pets',
    every: 10 * MINUTE,
    run: async () => {
      const r = await sweepPets();
      if (r.expired + r.asleep + r.ranAway > 0) log.info('pet sweep', r);
    },
  },
  {
    // Pictures older than COMPRESS_AFTER_DAYS, made smaller. Does nothing without
    // zk-media (lib/media.ts), which then has said so once. A limited number at
    // once, and late: it is work for the processor.
    name: 'compress-pictures',
    every: env.IMAGE_COMPRESS_SWEEP_INTERVAL_HOURS * HOUR,
    first: 10 * MINUTE,
    off: !env.IMAGE_COMPRESS_ENABLED && 'IMAGE_COMPRESS_ENABLED=false',
    run: async () => {
      const { runCompressionSweep } = await import('./services/imageCompression');
      const { processed, compressed, bytesSaved } = await runCompressionSweep();
      if (processed > 0) log.info('image compression sweep', { processed, compressed, bytesSaved });
    },
  },
  {
    // Run out or used up for longer than the grace time. Nearly every invite lives
    // for 24 hours, so the table would only grow.
    name: 'invites',
    every: 6 * HOUR,
    first: MINUTE,
    off: !env.INVITE_PRUNE_ENABLED && 'INVITE_PRUNE_ENABLED=false',
    run: async () => said('expired invites pruned', await pruneDeadInvites(env.INVITE_PRUNE_GRACE_DAYS * 24 * HOUR)),
  },
  {
    // Nobody has a guardian from 18 on. Whoever asks is told so at once
    // (getActiveParentIds); this only tidies the rows.
    name: 'children-of-age',
    every: env.PARENT_LINK_AGE_CHECK_INTERVAL_HOURS * HOUR,
    first: 5 * MINUTE,
    off: !env.PARENT_LINK_AGE_CHECK_ENABLED && 'PARENT_LINK_AGE_CHECK_ENABLED=false',
    run: async () => said('supervision links auto-released (child turned 18)', (await sweepParentLinksByAge()).revoked),
  },
  {
    // What a child has asked for, or what waits for a guardian's yes, is over
    // after 30 days for everybody who looks. Deleted a day later at most.
    name: 'unanswered-requests',
    every: 24 * HOUR,
    first: 5 * MINUTE,
    run: async () => said('unanswered requests of children deleted', await deleteUnanswered()),
  },
  {
    // Links from before a bot could be nobody's guardian. Once is enough.
    name: 'bots-as-guardians',
    first: 5 * MINUTE,
    run: async () => said('supervision links of bots ended', await endLinksOfBots()),
  },
  {
    // Perk tiers given for a time. One that has run out counts for nothing
    // anyway; this only tidies the rows.
    name: 'perks',
    every: HOUR,
    first: 6 * MINUTE,
    run: async () => {
      const { sweepExpiredSubscriptions } = await import('./services/subscriptions');
      said('perk tiers expired', await sweepExpiredSubscriptions());
    },
  },
  {
    // Bans for 1, 3 or 6 months. The same: who signs in is let in already.
    name: 'timed-bans',
    every: HOUR,
    first: 6 * MINUTE,
    run: async () => {
      const { sweepExpiredInstanceBans } = await import('./services/instanceBans');
      said('timed instance bans auto-lifted', await sweepExpiredInstanceBans());
    },
  },
  {
    // How many are in each server that can be found in Discover: counted here, so
    // that the list needn't count at every look.
    name: 'member-counts',
    every: 10 * MINUTE,
    first: 30 * SECOND,
    run: async () => said('discovery member counts refreshed', await refreshDiscoverableMemberCounts()),
  },
  {
    // Events begin and end. The apps show their start to the minute.
    name: 'events',
    every: MINUTE,
    run: async () => {
      const { runEventStatusSweep } = await import('./services/events');
      const { activated, completed } = await runEventStatusSweep();
      if (activated > 0 || completed > 0) log.info('event status sweep', { activated, completed });
    },
  },
  { name: 'polls', every: MINUTE, run: endPolls },
  {
    // Whoever has been muted for longer than their server allows moves into its
    // AFK channel, where nobody's microphone is on.
    name: 'afk',
    every: 30 * SECOND,
    run: moveWhoIsAway,
  },
  { name: 'scheduled-messages', every: MINUTE, run: sendScheduled },
  { name: 'threads', every: MINUTE, run: archiveThreads },
  {
    // Files nothing shows, mostly from events that were never made. Walks the whole
    // folder, so neither often nor right after the start. Not those that are older than
    // all there is: they are of another database, a lost one perhaps, and there may be
    // no other copy. Whoever runs this decides about them. The accounts alone don't
    // tell how old this database is, the first of them may be gone.
    name: 'unused-files',
    every: HOUR,
    first: 5 * MINUTE,
    run: async () => {
      const { runAttachmentGcSweep } = await import('./services/uploads');
      const { db } = await import('./db');
      const { sql } = await import('drizzle-orm');
      const [first] = await db.execute<{ id: string | null }>(
        sql`SELECT least((SELECT min(id) FROM users), (SELECT min(id) FROM channels), (SELECT min(id) FROM messages))::text AS id`,
      );
      if (!first?.id) return;
      const { scanned, deleted } = await runAttachmentGcSweep(BigInt(first.id));
      if (deleted > 0) log.info('attachment GC sweep', { scanned, deleted });
    },
  },
  {
    // Deleted servers that weren't empty yet when their process ended.
    name: 'deleted-servers',
    every: HOUR,
    first: 5 * MINUTE,
    run: async () => void (await (await import('./services/purge')).finishRemovals()),
  },
  {
    // Pictures from before they were fitted to their spots, once.
    name: 'fit-old-pictures',
    first: 3 * MINUTE,
    run: async () => void (await (await import('./services/oldPictures')).fitOldPictures({ stopping: () => stopping })),
  },
  {
    // The full-size file of attachments older than ATTACHMENT_RETENTION_DAYS, so that
    // the disk doesn't only fill. Messages, rows and thumbnails stay, and so does
    // what is pinned and, unless a setting says otherwise, whatever has no
    // thumbnail: there the original is the only copy. It really deletes;
    // ATTACHMENT_RETENTION_DRY_RUN=true only says what it would.
    name: 'old-files',
    every: 24 * HOUR,
    first: 6 * MINUTE,
    off: env.ATTACHMENT_RETENTION_DAYS <= 0 && 'ATTACHMENT_RETENTION_DAYS=0',
    run: ageOutFiles,
  },
];

/**
 * Polls whose time is over. The apps are told the poll's number and when it
 * closed: they change that in place, which is much less than the whole message.
 * Votes after the end are refused anyway (vote()).
 */
async function endPolls(): Promise<void> {
  const { runPollExpirySweep } = await import('./services/polls');
  const closed = await runPollExpirySweep();
  if (closed.length === 0) return;
  log.info('poll expiry sweep', { closed: closed.length });

  const { db, schema } = await import('./db');
  const { inArray } = await import('drizzle-orm');
  const dispatch = await import('./gateway/dispatch');
  const channelRows = await db
    .select({ id: schema.channels.id, guildId: schema.channels.guildId })
    .from(schema.channels)
    .where(inArray(schema.channels.id, [...new Set(closed.map((c) => c.channelId))]));
  const guildByChannel = new Map(channelRows.map((c) => [c.id, c.guildId]));
  // One for all, so that everybody reads the same time.
  const closedAt = new Date();
  for (const { pollId, messageId, channelId } of closed) {
    try {
      dispatch.messagePollUpdate({ pollId, messageId, channelId, guildId: guildByChannel.get(channelId) ?? null, closedAt });
    } catch (err) {
      log.warn('poll expiry broadcast failed for one poll', { pollId: pollId.toString(), err });
    }
  }
}

async function moveWhoIsAway(): Promise<void> {
  const { sweepAfkMutedMembers } = await import('./services/voice');
  const dispatch = await import('./gateway/dispatch');
  const moves = await sweepAfkMutedMembers();
  if (moves.length === 0) return;
  log.info('AFK auto-move sweep', { moved: moves.length });
  for (const m of moves) {
    try {
      dispatch.voiceStateMoved(m.fromChannelId, m.voiceState);
    } catch (err) {
      log.warn('AFK auto-move broadcast failed for one member', { userId: m.userId.toString(), err });
    }
  }
}

/**
 * Messages for later whose time has come, at most 50 at once. They are claimed
 * first, so nobody else sends them too. Each asks again whether its author may
 * write there by now. One that fails is tried twice more and then stays in the
 * author's list with the reason; if the server was only too busy to look, it
 * waits a round. None holds up the others.
 */
async function sendScheduled(): Promise<void> {
  const scheduled = await import('./services/scheduledMessages');
  const due = await scheduled.claimDue();
  if (due.length === 0) return;
  const { db, schema } = await import('./db');
  const { inArray } = await import('drizzle-orm');
  const [channels, authors] = await Promise.all([
    db.select().from(schema.channels).where(inArray(schema.channels.id, [...new Set(due.map((r) => r.channelId))])),
    db.select().from(schema.users).where(inArray(schema.users.id, [...new Set(due.map((r) => r.authorId))])),
  ]);
  const channelById = new Map(channels.map((c) => [c.id, c]));
  const authorById = new Map(authors.map((u) => [u.id, u]));
  const count = { sent: 0, failed: 0, postponed: 0 };
  for (const row of due) {
    try {
      // Those before it took their time.
      if (!(await scheduled.stillWaits(row.id))) continue;
      const channel = channelById.get(row.channelId);
      if (!channel) throw new Error('Channel no longer exists');
      await scheduled.fireScheduled({ row, channel, author: authorById.get(row.authorId) ?? null });
      await scheduled.completeScheduled(row.id);
      count.sent++;
    } catch (err) {
      count[await scheduled.recordFireFailure(row.id, err).catch(() => 'failed' as const)]++;
    }
  }
  log.info('scheduled message sweep', { due: due.length, ...count });
}

/** Threads and posts nobody has written in for as long as they stay open. The
 *  apps are told, so that one turns grey, or read-only, while it is looked at. */
async function archiveThreads(): Promise<void> {
  const { runThreadAutoArchiveSweep } = await import('./services/threads');
  const { toChannel } = await import('./lib/dto');
  const dispatch = await import('./gateway/dispatch');
  const archived = await runThreadAutoArchiveSweep();
  if (archived.length === 0) return;
  log.info('thread auto-archive sweep', { archived: archived.length });
  for (const thread of archived) {
    if (!thread.guildId) continue; // defense; shouldn't happen
    try {
      dispatch.channelUpdate({ channelDTO: toChannel(thread), channelId: thread.id, guildId: thread.guildId });
    } catch (err) {
      log.warn('thread archive broadcast failed for one thread', { threadId: thread.id.toString(), err });
    }
  }
}

async function ageOutFiles(): Promise<void> {
  const { runAttachmentRetentionSweep } = await import('./services/uploads');
  const dryRun = env.ATTACHMENT_RETENTION_DRY_RUN;
  const r = await runAttachmentRetentionSweep({
    days: env.ATTACHMENT_RETENTION_DAYS,
    dryRun,
    reapUnthumbed: env.ATTACHMENT_RETENTION_REAP_UNTHUMBED,
  });
  if (r.candidates === 0) return;
  log.info(dryRun ? 'attachment retention (DRY RUN — would reclaim)' : 'attachment retention sweep', {
    candidates: r.candidates,
    expired: r.expired,
    mb: Math.round(r.bytes / 1048576),
    // What it did NOT reach: without a thumbnail the original is the only copy.
    skippedNoThumbnail: r.skippedNoThumbnail,
    skippedMb: Math.round(r.skippedNoThumbnailBytes / 1048576),
  });
}

/** Once, now. False if it failed. */
export async function runJob(job: Job): Promise<boolean> {
  const begun = Date.now();
  let ok = true;
  try {
    await job.run();
  } catch (err) {
    ok = false;
    if (!stopping) log.error('job failed', { job: job.name, err });
  }
  await noteJob(job.name, { at: begun, ms: Date.now() - begun, ok, by: 'node' });
  return ok;
}

/** Starts their clocks. Returns how to stop them. */
export function startJobs(all = jobs): () => void {
  stopping = false;
  const on = all.filter((job) => !job.off);
  const timers = on.flatMap((job) => {
    const run = async () => {
      if (!(await isLeftToRust(job.name))) await runJob(job);
    };
    return [
      ...(job.first === undefined ? [] : [leaderTimeout(run, job.first)]),
      ...(job.every === undefined ? [] : [leaderInterval(run, job.every)]),
    ];
  });
  log.info('jobs', {
    count: on.length,
    ...(on.length < all.length && { off: all.flatMap((job) => job.off || []).join(',') }),
    ...(env.RUST_JOBS.length > 0 && { leftToRust: env.RUST_JOBS.join(',') }),
  });
  return () => {
    stopping = true;
    timers.forEach(clearTimeout);
  };
}
