-- Deleting a server, a channel or an account looks for everything that hangs
-- on each message and channel in it. Without these that meant reading a whole
-- table for every single one: 50,000 messages took 23 s while 20,000 messages
-- were saved somewhere, and nobody could change anything meanwhile. Now: 1.7 s.
CREATE INDEX IF NOT EXISTS "saved_messages_message_idx" ON "saved_messages" ("message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "flagged_messages_message_idx" ON "flagged_messages" ("message_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "flagged_messages_channel_idx" ON "flagged_messages" ("channel_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "read_states_channel_idx" ON "read_states" ("channel_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "dm_notification_prefs_channel_idx" ON "dm_notification_prefs" ("channel_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_messages_channel_idx" ON "scheduled_messages" ("channel_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_events_channel_idx" ON "scheduled_events" ("location_channel_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "reaction_roles_channel_idx" ON "reaction_roles" ("channel_id");
--> statement-breakpoint
-- The server's name is put on them before it goes.
CREATE INDEX IF NOT EXISTS "security_events_guild_idx" ON "security_events" ("guild_id") WHERE "guild_id" IS NOT NULL;
--> statement-breakpoint
-- The same for a role.
CREATE INDEX IF NOT EXISTS "reaction_roles_role_idx" ON "reaction_roles" ("role_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "permission_overrides_target_idx" ON "permission_overrides" ("target_id");
