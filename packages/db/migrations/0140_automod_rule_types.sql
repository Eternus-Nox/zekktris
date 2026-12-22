-- Automod link filters, and any rule set to log_only, could never be saved:
-- 0033 created the table with CHECK constraints on rule_type and action, and
-- 0045, which added the values, took the columns to be unconstrained. Every
-- such rule the server settings offer failed with a 500.
--
-- The checks are widened to what the API stores (apps/api/src/routes/guilds.ts
-- actionSchema and ruleTypeSchema), so a typo still can't be stored; a value
-- added there needs its check widened here.
--
-- regex_pattern stays out, though 0045 added it too: a pattern can hold up the
-- whole server for hours, and until an engine that can't is in place the API
-- refuses those rules (apps/api/src/services/automod.ts). Leaving it out here
-- keeps them out of an older server as well, should an update be rolled back.
ALTER TABLE "automod_rules" DROP CONSTRAINT IF EXISTS "automod_rules_rule_type_check";
--> statement-breakpoint
ALTER TABLE "automod_rules" ADD CONSTRAINT "automod_rules_rule_type_check" CHECK (
  "rule_type" IN ('word_blocklist', 'link_filter', 'repeat_message', 'mention_spam')
);
--> statement-breakpoint
ALTER TABLE "automod_rules" DROP CONSTRAINT IF EXISTS "automod_rules_action_check";
--> statement-breakpoint
ALTER TABLE "automod_rules" ADD CONSTRAINT "automod_rules_action_check" CHECK (
  "action" IN ('block', 'block_and_timeout', 'log_only')
);
