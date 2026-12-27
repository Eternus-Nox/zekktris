-- What follows someone who leaves a server and comes back: a time-out that is
-- still running, and the channels where something was denied to them alone
-- (channel id -> permission bits, both as text).
CREATE TABLE IF NOT EXISTS "kept_restrictions" (
  "guild_id" bigint NOT NULL REFERENCES "guilds"("id") ON DELETE CASCADE,
  "user_id" bigint NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "timed_out_until" timestamptz,
  "denied" jsonb NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY ("guild_id", "user_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kept_restrictions_user_idx" ON "kept_restrictions" ("user_id");
