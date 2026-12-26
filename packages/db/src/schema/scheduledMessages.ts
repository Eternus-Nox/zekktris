/**
 * Scheduled messages
 * ------------------
 * Queue of messages composed-now-for-send-later. A background
 * worker (see apps/api/src/workers/scheduledMessages.ts) polls
 * this table every minute and processes due rows by creating
 * real messages and deleting the schedule entry.
 *
 * See migration 0046_scheduled_messages.sql for the column
 * rationale.
 */
import { sql } from 'drizzle-orm';
import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import { users } from './users';
import { channels } from './channels';

export const scheduledMessages = pgTable(
  'scheduled_messages',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey(),
    authorId: bigint('author_id', { mode: 'bigint' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    channelId: bigint('channel_id', { mode: 'bigint' })
      .notNull()
      .references(() => channels.id, { onDelete: 'cascade' }),
    content: text('content').notNull().default(''),
    /** Opaque JSON blob — the worker passes whatever was put here
        through to the message creator at send time. Typical
        contents: an array of { url, filename, contentType, size }
        objects, but the worker doesn't introspect; the message
        send path knows how to consume it. */
    attachmentsJson: jsonb('attachments_json')
      .notNull()
      .$type<unknown[]>()
      .default([]),
    replyToMessageId: bigint('reply_to_message_id', { mode: 'bigint' }),
    scheduledFor: timestamp('scheduled_for', {
      withTimezone: true,
    }).notNull(),
    /** Send-attempt counter. Bumped by the worker on each try; after
        3 failed attempts the worker stops trying. The row stays
        visible in the user's scheduled list so they can inspect
        the last_error and decide what to do. */
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    /** Worker claim marker. Set when a worker atomically claims this row for
        sending (so concurrent ticks / replicas can't both grab it); cleared on
        failure (to retry) and the row is deleted on success. A claim older than
        the stale window is reclaimable, covering a worker that died mid-send. */
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // Partial — matches migration 0046's `WHERE attempts < 3`, which the
    // worker's claim query depends on. Declared here so a future
    // drizzle-kit generate/push doesn't recreate it without the predicate.
    // For the deletion of a channel.
    byChannel: index('scheduled_messages_channel_idx').on(t.channelId),
    dueIdx: index('idx_scheduled_messages_due')
      .on(t.scheduledFor)
      .where(sql`attempts < 3`),
    authorIdx: index('idx_scheduled_messages_author').on(
      t.authorId,
      t.scheduledFor,
    ),
  }),
);

export type ScheduledMessage = typeof scheduledMessages.$inferSelect;
