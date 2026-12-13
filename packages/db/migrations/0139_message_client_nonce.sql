-- Idempotent message sends: the client's nonce, stored and unique per sender
-- per channel, so a send that is POSTed twice is stored once.
--
-- Every app puts a fresh random nonce on each send (a UUID on iOS, Android,
-- the Apple Watch's composer and the share sheet; `local-<ms>-<random>` on web
-- and desktop, `fwd-<ms>-<random>` for a web forward). A send that goes out
-- again by itself (the iPhone app's replay, an HTTP stack's re-send, the share
-- sheet's retry) repeats it, and so does sending it again by hand: Retry on a
-- failed text message in every app (the watch's composer included) and on any
-- failed send on web and desktop, Send again on photos or files put back in
-- the iPhone composer after a failed send, and Send on a share that failed in
-- the share sheet, finished from the app. Not yet covered: Siri and Shortcuts
-- sends from the watch carry none, and a voice note sent again from the
-- iPhone, or photos, files or a voice note sent again from the Android
-- composer, get a new nonce.
-- Until now the server only echoed the nonce back. A
-- send whose request reached the server but whose answer didn't make it back
-- (a Wi-Fi to cellular handoff, a dropped tunnel connection, an app suspended
-- mid-request) was then sent again, by the iPhone app's automatic replay on
-- "network connection lost", by Android's HTTP client, by the browser, by the
-- share sheet's background upload, or by the sender tapping Retry. Each repeat
-- was stored as a NEW message, so the recipient saw it twice and got two
-- notifications. Now a repeat finds the first copy through this index and the
-- API answers with it, without storing, broadcasting or pushing anything again.
--
-- NULL for everything that carries no nonce: rows from before this migration,
-- bots (third-party bots may reuse a nonce on purpose, so they keep the old
-- echo-only behaviour), webhooks, system messages and scheduled sends. The
-- index is partial over the rows that have one.
--
-- Adding a nullable column is metadata-only. The index build reads the whole
-- table once, but it indexes no existing row (every one is NULL).
--
-- NOTE FOR LARGE DEPLOYMENTS: pending migrations run in one transaction, so
-- the ALTER's ACCESS EXCLUSIVE lock on `messages` is held until they commit:
-- while the index builds, the table can be neither read nor written. On a very
-- large table, build the index out-of-band first (CONCURRENTLY can't run in
-- here):
--   ALTER TABLE messages ADD COLUMN IF NOT EXISTS client_nonce varchar(64);
--   CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS messages_client_nonce_idx
--     ON messages (channel_id, author_id, client_nonce)
--     WHERE client_nonce IS NOT NULL;
-- A CONCURRENTLY build that fails or is cancelled leaves an INVALID index
-- behind (pg_index.indisvalid = false) that IF NOT EXISTS would accept as
-- built. The DO block below drops such a leftover so it is built again; a
-- valid index makes both steps no-ops. Only sends that carry a nonce depend
-- on the index (as their ON CONFLICT arbiter); nothing else touches it.
ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "client_nonce" varchar(64);
--> statement-breakpoint
-- The leftover is looked up on the table itself, resolved through search_path
-- exactly as the ALTER above and the CREATE below resolve "messages" (an
-- index lives in its table's schema), and dropped by its schema-qualified
-- name, so it is found whatever schema is first on the search_path.
DO $$
DECLARE
  leftover regclass;
BEGIN
  SELECT i.indexrelid::regclass INTO leftover
    FROM pg_index i
    JOIN pg_class c ON c.oid = i.indexrelid
   WHERE i.indrelid = '"messages"'::regclass
     AND c.relname = 'messages_client_nonce_idx'
     AND NOT i.indisvalid;
  IF leftover IS NOT NULL THEN
    EXECUTE format('DROP INDEX %s', leftover);
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "messages_client_nonce_idx"
  ON "messages" ("channel_id","author_id","client_nonce")
  WHERE "client_nonce" IS NOT NULL;
