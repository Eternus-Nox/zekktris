-- Web Push endpoints whose registration was dropped by a delete that ends
-- sessions: one session revoked or logged out (including a refresh-token
-- reuse), the other sessions signed out (log out everywhere, a password
-- change, staff sign-out, a ban), or a password reset. Kept for a while so the
-- browser can take its subscription back when its owner next signs in or opens
-- the app there, and can tell a sign-out from a device removed on purpose.
--
-- Registrations from before migration 0141 have no session, so signing the
-- other sessions out deletes them. A browser recognizes its own subscription
-- by a marker it writes when it loads the new web app, or by the server still
-- listing it; one that hadn't loaded the app since the update had neither,
-- and its notifications stopped for good. GET /users/@me/push-subscriptions
-- now also lists the hashes dropped in the last 60 days, so such a browser
-- re-registers. Only the account's own dropped endpoints are listed, so no
-- browser is ever signed up for another account. Registering the endpoint
-- again (for any account: the newest registration wins), removing it, or the
-- push service reporting it gone deletes its rows here, hence the index on
-- endpoint_hash.
CREATE TABLE IF NOT EXISTS "dropped_push_endpoints" (
  "user_id" bigint NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "endpoint_hash" text NOT NULL,
  "dropped_at" timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY ("user_id", "endpoint_hash")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dropped_push_endpoints_endpoint_hash_idx" ON "dropped_push_endpoints" ("endpoint_hash");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dropped_push_endpoints_dropped_at_idx" ON "dropped_push_endpoints" ("dropped_at");
