/**
 * Reports service
 * ---------------
 * Create + manage the per-guild moderation queue. Filing is open to any
 * member; listing and resolving is gated (in the route) to moderators.
 */
import { db, schema } from '../db';
import { and, eq, desc, lt, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { errors } from '../errors';
import type { AuditEntryWithActor } from './audit';
import { nextSnowflake } from '../snowflake';
import { Permissions, hasPermission } from '@zekktris/shared/permissions';
import { computeMemberGuildPermissions, listViewableGuildChannelIds } from './permissions';

export type ReportReason = 'spam' | 'harassment' | 'nsfw' | 'violence' | 'other';
export type ReportStatus = 'open' | 'resolved' | 'dismissed';

export interface CreateReportInput {
  guildId: bigint;
  reporterId: bigint;
  targetType: 'message' | 'user';
  /** Reported user, or the author of the reported message. */
  targetUserId: bigint | null;
  messageId?: bigint | null;
  channelId?: bigint | null;
  messageContent?: string | null;
  reason: ReportReason;
  details?: string | null;
}

/**
 * File a report. Deduped: an existing OPEN report by the same reporter
 * against the same target is returned as-is rather than creating a new row,
 * so spamming the report button doesn't flood the queue.
 */
export async function createReport(input: CreateReportInput) {
  const dupConds = [
    eq(schema.reports.guildId, input.guildId),
    eq(schema.reports.reporterId, input.reporterId),
    eq(schema.reports.status, 'open'),
    eq(schema.reports.targetType, input.targetType),
  ];
  if (input.targetType === 'message' && input.messageId != null) {
    dupConds.push(eq(schema.reports.messageId, input.messageId));
  } else if (input.targetType === 'user' && input.targetUserId != null) {
    // A user-report has no messageId — distinguish it from message-reports
    // about that same user so the two don't collapse together.
    dupConds.push(eq(schema.reports.targetUserId, input.targetUserId));
    dupConds.push(isNull(schema.reports.messageId));
  }
  const [row] = await db.transaction(async (tx) => {
    // One at a time per reporter, or two taps on the button are two reports.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${'reports:' + input.reporterId.toString()}, 0))`,
    );
    const dup = await tx
      .select()
      .from(schema.reports)
      .where(and(...dupConds))
      .limit(1);
    if (dup.length > 0) return dup;

    return tx
      .insert(schema.reports)
      .values({
        id: nextSnowflake(),
        guildId: input.guildId,
        reporterId: input.reporterId,
        targetType: input.targetType,
        targetUserId: input.targetUserId,
        messageId: input.messageId ?? null,
        channelId: input.channelId ?? null,
        messageContent: input.messageContent ?? null,
        reason: input.reason,
        details: input.details ?? null,
      })
      .returning();
  });
  if (!row) throw errors.internal('Report creation failed');
  return row;
}

export interface ListReportsOptions {
  /** Leaves out the reports about this moderator: nobody handles those about
   *  themselves, or learns who filed them. */
  viewerId?: bigint;
  status?: ReportStatus | 'all';
  /** Filter to message-reports or user-reports. Omit for both. */
  targetType?: 'message' | 'user';
  before?: bigint;
  limit?: number;
}

export interface ReportRow {
  report: schema.Report;
  reporter: schema.User | null;
  target: schema.User | null;
}

const notAbout = (userId: bigint) => sql`${schema.reports.targetUserId} IS DISTINCT FROM ${userId}`;

export async function listReports(
  guildId: bigint,
  opts: ListReportsOptions = {},
): Promise<ReportRow[]> {
  const limit = Math.max(1, Math.min(100, opts.limit ?? 50));
  const conds = [eq(schema.reports.guildId, guildId)];
  if (opts.viewerId !== undefined) conds.push(notAbout(opts.viewerId));
  if (opts.status && opts.status !== 'all') {
    conds.push(eq(schema.reports.status, opts.status));
  }
  if (opts.targetType !== undefined) {
    conds.push(eq(schema.reports.targetType, opts.targetType));
  }
  if (opts.before !== undefined) {
    conds.push(lt(schema.reports.id, opts.before));
  }
  // Two joins back to users (reporter + reported), so alias both.
  const reporter = alias(schema.users, 'report_reporter');
  const target = alias(schema.users, 'report_target');
  const rows = await db
    .select({ report: schema.reports, reporter, target })
    .from(schema.reports)
    .leftJoin(reporter, eq(reporter.id, schema.reports.reporterId))
    .leftJoin(target, eq(target.id, schema.reports.targetUserId))
    .where(and(...conds))
    .orderBy(desc(schema.reports.id))
    .limit(limit);
  return rows.map((r) => ({ report: r.report, reporter: r.reporter, target: r.target }));
}

export async function countOpenReports(guildId: bigint, viewerId: bigint): Promise<number> {
  const [r] = await db
    .select({ c: sql<number>`count(*)::int` })
    .from(schema.reports)
    .where(and(eq(schema.reports.guildId, guildId), eq(schema.reports.status, 'open'), notAbout(viewerId)));
  return Number(r?.c ?? 0);
}

/** Resolve or dismiss a report. Returns the updated row (throws if the
 *  report doesn't belong to this guild / doesn't exist). */
export async function handleReport(
  guildId: bigint,
  reportId: bigint,
  handlerId: bigint,
  action: 'resolve' | 'dismiss',
  note?: string | null,
): Promise<schema.Report> {
  const status: ReportStatus = action === 'resolve' ? 'resolved' : 'dismissed';
  const [row] = await db
    .update(schema.reports)
    .set({
      status,
      handledById: handlerId,
      handledAt: new Date(),
      resolutionNote: note ?? null,
    })
    .where(and(eq(schema.reports.guildId, guildId), eq(schema.reports.id, reportId)))
    .returning();
  if (!row) throw errors.notFound('Report');
  return row;
}

/**
 * Whose report snapshots a moderator may read. The copy of a reported
 * message is the channel's content, so it is shown only to a moderator who
 * can read that channel's history now. The queue is open to anyone with a
 * moderation permission (kick, ban, timeout, manage server), and without
 * this a moderator shut out of a channel could read it through the reports
 * filed there. Owners and ADMINISTRATOR holders read every channel, deleted
 * ones included.
 */
export type SnapshotAccess = 'all' | ReadonlySet<bigint>;

export async function snapshotAccessFor(
  guildId: bigint,
  viewerId: bigint,
): Promise<SnapshotAccess> {
  const perms = await computeMemberGuildPermissions(guildId, viewerId);
  if (hasPermission(perms, Permissions.ADMINISTRATOR)) return 'all';
  return new Set(
    await listViewableGuildChannelIds(guildId, viewerId, {
      alsoRequire: Permissions.READ_MESSAGE_HISTORY,
    }),
  );
}

/** The report as this moderator may see it: the message snapshot is left
 *  out unless they can read the channel it was taken from. */
export function redactSnapshot<T extends { channelId: bigint | null; messageContent: string | null }>(
  report: T,
  access: SnapshotAccess,
): T {
  if (report.messageContent === null || access === 'all') return report;
  if (report.channelId !== null && access.has(report.channelId)) return report;
  return { ...report, messageContent: null };
}

/** The audit log as this reader may see it. AutoMod quotes there what it
 *  caught (automod.rule_triggered, services/messageGates.ts), and that is the
 *  channel's content as well. */
export async function redactQuotes(
  guildId: bigint,
  viewerId: bigint,
  rows: AuditEntryWithActor[],
): Promise<AuditEntryWithActor[]> {
  const changesOf = (row: AuditEntryWithActor) =>
    (row.entry.changes ?? {}) as { snippet?: string; channelId?: string };
  if (!rows.some((row) => changesOf(row).snippet !== undefined)) return rows;
  const access = await snapshotAccessFor(guildId, viewerId);
  if (access === 'all') return rows;
  return rows.map((row) => {
    const { snippet, ...rest } = changesOf(row);
    if (snippet === undefined || access.has(BigInt(rest.channelId ?? 0))) return row;
    return { ...row, entry: { ...row.entry, changes: rest } };
  });
}
