import { pgTable, bigint, text, boolean, integer, timestamp, index } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import type { PetColorId, PetStatus } from '@zekktris/shared/pets';
import { users } from './users';
import { guilds } from './guilds';
import { channels } from './channels';

/**
 * Instance security log + word-ban list (Admin → Security).
 *
 * `security_events` records malicious/abusive behavior detected by the
 * message pipeline: spam bursts (rate-limit applied), banned-word hits
 * (message rejected), and room for future detectors. Events reference the
 * actor with SET NULL so the trail survives account deletion.
 *
 * E2EE content is NEVER inspected — encrypted channels are exempt from
 * both detectors (ciphertext is opaque; the spam counter could technically
 * run on metadata, but encrypted DMs are deliberately out of scope).
 */
export const securityEvents = pgTable(
  'security_events',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey(),
    /** Automated detectors ('spam_limited' | 'banned_word') plus staff-action
        audit kinds ('staff_ban', 'staff_gift', …). Text — extend freely. */
    kind: text('kind').notNull(),
    /** The TARGET of the event (message author / actioned user). */
    userId: bigint('user_id', { mode: 'bigint' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    /** WHO performed a staff action (null for automated detections). */
    actorId: bigint('actor_id', { mode: 'bigint' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    /** Null once the server has been purged; the event survives it (same
        reasoning as reports.guild_id). */
    guildId: bigint('guild_id', { mode: 'bigint' }).references(() => guilds.id, {
      onDelete: 'set null',
    }),
    /** The server's name, snapshotted at purge time. */
    guildName: text('guild_name'),
    channelId: bigint('channel_id', { mode: 'bigint' }),
    /** Human-readable summary ("matched word: …", "23 msgs in 10s"). */
    detail: text('detail').notNull(),
    /** Snapshot of the offending content (NOT stored for E2EE — exempt). */
    contentSnapshot: text('content_snapshot'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('security_events_created_idx').on(t.createdAt),
    index('security_events_user_idx').on(t.userId),
    index('security_events_kind_idx').on(t.kind),
    index('security_events_guild_idx').on(t.guildId).where(sql`${t.guildId} IS NOT NULL`),
    // Serves the Admin → Security "Staff" audit view: listEvents filters
    // `kind LIKE 'staff\_%'` and pages by id DESC. Partial (staff rows only)
    // so it stays tiny and serves both the filter and the ordered keyset.
    index('security_events_staff_id_idx')
      .on(sql`${t.id} DESC`)
      .where(sql`${t.kind} LIKE 'staff\\_%'`),
  ],
);

/** Instance-wide banned words (case-insensitive whole-word match). */
export const securityBannedWords = pgTable('security_banned_words', {
  word: text('word').primaryKey(),
  /** 'blocked' = hard-blocked everywhere (slurs); 'watch' = alert/log only
      (general profanity). Defaults to 'blocked'. */
  severity: text('severity').notNull().default('blocked').$type<'blocked' | 'watch'>(),
  addedBy: bigint('added_by', { mode: 'bigint' }).references(() => users.id, {
    onDelete: 'set null',
  }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Singleton config row (id = 1) for the spam throttle. Admins tune it from
 * the Security tab; the message pipeline reads it through a short cache.
 */
export const securityConfig = pgTable('security_config', {
  id: integer('id').primaryKey().default(1),
  spamEnabled: boolean('spam_enabled').notNull().default(true),
  /** A user sending more than `spamMaxMessages` in `spamWindowSeconds`… */
  spamMaxMessages: integer('spam_max_messages').notNull().default(8),
  spamWindowSeconds: integer('spam_window_seconds').notNull().default(10),
  /** …is limited to one message per minute for `spamCooldownSeconds`. */
  spamCooldownSeconds: integer('spam_cooldown_seconds').notNull().default(600),
  wordFilterEnabled: boolean('word_filter_enabled').notNull().default(true),
});

/**
 * Daily messaging streaks for 1:1 DMs. A streak day counts when BOTH
 * participants message within the same UTC calendar day; consecutive
 * counted days build the streak (capped at 10,000 in the API). Computed
 * from message timestamps only, so E2EE conversations work — content is
 * never read.
 */
export const dmStreaks = pgTable(
  'dm_streaks',
  {
    channelId: bigint('channel_id', { mode: 'bigint' }).primaryKey(),
    userAId: bigint('user_a_id', { mode: 'bigint' }).notNull(),
    userBId: bigint('user_b_id', { mode: 'bigint' }).notNull(),
    /** Last UTC day (YYYY-MM-DD) each side messaged. */
    lastDayA: text('last_day_a'),
    lastDayB: text('last_day_b'),
    /** The day before lastDayA / lastDayB on which that side messaged, so a
     *  late call for an older day can still credit it (migration 0135). */
    prevDayA: text('prev_day_a'),
    prevDayB: text('prev_day_b'),
    /** Last UTC day the streak was credited. */
    lastCountedDay: text('last_counted_day'),
    streak: integer('streak').notNull().default(0),
    bestStreak: integer('best_streak').notNull().default(0),
    /** UTC day (YYYY-MM-DD) the "streak expires soon" warning was last sent for
     *  this DM. A text watermark (not a bool) so it self-resets across days:
     *  "already warned today" == (streakWarnedForDay === today). Set atomically
     *  by the warning sweep so two ticks/replicas never double-send. */
    streakWarnedForDay: text('streak_warned_for_day'),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // `bestStreakForUser` filters `userAId = $1 OR userBId = $1`; two
    // single-column indexes let Postgres BitmapOr them (a composite would
    // only serve the leading column). The primary key already covers
    // `channelId` lookups used by the per-DM streak read.
    byUserA: index('dm_streaks_user_a_idx').on(t.userAId),
    byUserB: index('dm_streaks_user_b_idx').on(t.userBId),
    // Hot path for the expiry-warning sweep: WHERE streak > 0 AND
    // last_counted_day = :yesterday. Partial (live streaks only).
    warnSweep: index('dm_streaks_warn_sweep_idx')
      .on(t.lastCountedDay)
      .where(sql`${t.streak} > 0`),
  }),
);

/**
 * Zekk Pets — the shared virtual pet of a 1:1 DM, raised by keeping its
 * messaging streak going (rules: @zekktris/shared/pets and
 * apps/api/src/services/pets.ts). At most one per DM, so keyed by the
 * channel; the pair is sorted like dm_streaks (userAId < userBId). Declined,
 * cancelled and expired invites and pets that ran away are deleted.
 * Migration 0134.
 */
export const dmPets = pgTable(
  'dm_pets',
  {
    channelId: bigint('channel_id', { mode: 'bigint' })
      .primaryKey()
      .references(() => channels.id, { onDelete: 'cascade' }),
    userAId: bigint('user_a_id', { mode: 'bigint' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    userBId: bigint('user_b_id', { mode: 'bigint' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** CHECK'd in SQL to these three. */
    status: text('status').notNull().$type<PetStatus>(),
    invitedBy: bigint('invited_by', { mode: 'bigint' }),
    name: text('name').notNull().default('Zekk'),
    /** The pet's own colour (a PetColorId), the same for both people: the
     *  inviter's pick, else the DM's colour (petColorForChannel). Nullable
     *  with no default so a build from before migration 0136 can still
     *  insert; the API draws NULL, or an id it doesn't know (a newer
     *  server's), in the DM's colour (resolvePetColor). */
    color: text('color').$type<PetColorId>(),
    points: integer('points').notNull().default(0),
    level: integer('level').notNull().default(0),
    adoptedAt: timestamp('adopted_at', { withTimezone: true }),
    /** Last UTC day (YYYY-MM-DD) both people messaged. */
    lastFedDay: text('last_fed_day'),
    /** UTC day the three counters below belong to; any other value reads as
     *  "nothing done yet today". */
    taskDay: text('task_day'),
    /** Each side's messages on taskDay, capped at the chatty goal. */
    countA: integer('count_a').notNull().default(0),
    countB: integer('count_b').notNull().default(0),
    /** taskDay's completed tasks, a mask of PET_TASKS bits. */
    tasksDone: integer('tasks_done').notNull().default(0),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    // The sweep: active pets fed before yesterday, pets fed 4+ days ago, and
    // invites (status prefix).
    sweep: index('dm_pets_sweep_idx').on(t.status, t.lastFedDay),
  }),
);

/**
 * WebAuthn passkeys. One row per registered credential (a user can have many —
 * a phone, a laptop, a hardware key). `credentialId` is GLOBALLY unique because
 * discoverable login looks it up before the user is known. `publicKey` +
 * `counter` are the verification material; the counter guards against
 * cloned-authenticator replay. Binary fields are stored base64url as text,
 * like the rest of our key storage.
 */
export const webauthnCredentials = pgTable(
  'webauthn_credentials',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey(),
    userId: bigint('user_id', { mode: 'bigint' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** base64url of the raw credential ID. Globally unique. */
    credentialId: text('credential_id').notNull().unique(),
    /** base64url of the COSE public key bytes. */
    publicKey: text('public_key').notNull(),
    /** Authenticator signature counter (replay guard). */
    counter: bigint('counter', { mode: 'number' }).notNull().default(0),
    /** JSON array string of transports, e.g. ["internal","hybrid"]. */
    transports: text('transports'),
    /** User-facing label, e.g. "iPhone". */
    deviceName: text('device_name'),
    /** credentialBackedUp hint (synced passkey) — for UX only. */
    backedUp: boolean('backed_up').notNull().default(false),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  },
  (t) => ({
    byUser: index('webauthn_credentials_user_idx').on(t.userId),
  }),
);

/**
 * Staff notes on an account (Admin → Account Info). Free text, visible to
 * instance staff only — never to the account itself. authorId is SET NULL so
 * a note survives its author losing staff; userId cascades, but accounts are
 * tombstoned (deleted_at) rather than hard-deleted, so notes outlive account
 * deletion in practice. Migration 0125.
 */
export const staffNotes = pgTable(
  'staff_notes',
  {
    id: bigint('id', { mode: 'bigint' }).primaryKey(),
    userId: bigint('user_id', { mode: 'bigint' })
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    authorId: bigint('author_id', { mode: 'bigint' }).references(() => users.id, {
      onDelete: 'set null',
    }),
    body: text('body').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    byUserCreated: index('staff_notes_user_created_idx').on(t.userId, t.createdAt),
  }),
);
