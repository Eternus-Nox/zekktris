-- The achievement check (services/achievements.ts, at every sign-in and at most
-- once a minute while someone writes) looks at every "X joined" notice to count
-- who greeted newcomers first. No index helped it, so it read the whole
-- messages table each time: 61 ms with 200,000 messages, and growing with them.
-- With this one it takes 4 ms.
CREATE INDEX IF NOT EXISTS "messages_system_join_idx" ON "messages" ("channel_id", "id")
  WHERE "type" = 'system_join' AND "deleted_at" IS NULL;
