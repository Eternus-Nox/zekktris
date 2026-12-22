-- Push registrations belong to the session that registered them.
--
-- A Web Push subscription or an APNs/FCM token used to belong to the account
-- only, so signing out the session that registered it left it in place: one
-- registered from a stolen session kept receiving the account's notifications
-- (sender, message preview) after a password change, a single-session revoke
-- or a staff sign-out. Now each row records the session that last registered
-- it, and revoking a session deletes the rows it registered
-- (apps/api/src/auth/sessions.ts). Registering an existing row again rebinds
-- it to the caller's session.
--
-- Rows from before this migration stay NULL ("unbound") until their device
-- registers again. Anything that signs other sessions out (log out
-- everywhere, a password change, staff sign-out) deletes unbound rows too.
--
-- A session keeps its id across refresh-token rotation, so the binding holds
-- for the life of the login. Long-expired sessions are purged
-- (purgeExpiredSessions); SET NULL leaves their rows unbound rather than
-- blocking the purge. The indexes serve the per-session deletes and that SET
-- NULL.
--
-- Both tables hold one row per device, so the ALTERs and index builds are
-- quick, and the new foreign keys have only NULLs to check.
ALTER TABLE "push_subscriptions"
  ADD COLUMN IF NOT EXISTS "session_id" bigint REFERENCES "sessions"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "apns_device_tokens"
  ADD COLUMN IF NOT EXISTS "session_id" bigint REFERENCES "sessions"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "push_subscriptions_session_idx" ON "push_subscriptions" ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "apns_device_tokens_session_idx" ON "apns_device_tokens" ("session_id");
