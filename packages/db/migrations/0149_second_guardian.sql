-- When somebody said yes to a guardian for a child that has one already. That
-- one has to say yes too, and until then the link waits.
ALTER TABLE "parent_child_links" ADD COLUMN IF NOT EXISTS "agreed_at" timestamptz;
