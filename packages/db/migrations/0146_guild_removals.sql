-- Servers that are gone for everyone and still have to be emptied: that goes
-- in small steps, and after a restart it goes on from here (services/purge.ts).
-- Servers that were only marked as deleted long ago are not in it.
CREATE TABLE IF NOT EXISTS "guild_removals" (
  "guild_id" bigint PRIMARY KEY REFERENCES "guilds"("id") ON DELETE CASCADE,
  "begun_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Whether a message still shows the picture that a webhook had when it was
-- written. By the number in its address, /cdn/<number>/... Whoever posts can
-- write anything there, so only as much of it as a number can have: Postgres
-- takes no long text into an index, and would end the migration.
CREATE INDEX IF NOT EXISTS "messages_override_avatar_idx" ON "messages" (left(split_part("author_override_avatar", '/', 3), 20))
  WHERE "author_override_avatar" LIKE '/cdn/%' AND "deleted_at" IS NULL;
