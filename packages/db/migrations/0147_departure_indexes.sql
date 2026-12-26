-- When an account or a bot is deleted, Postgres looks for its rows in every
-- table that points to it. Without these it read all reactions and the whole
-- audit log each time. The log is also asked by person for one of the badges.
CREATE INDEX IF NOT EXISTS "reactions_user_idx" ON "reactions" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_log_actor_idx" ON "audit_log_entries" ("actor_id");
