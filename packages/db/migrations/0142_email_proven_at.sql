-- When the account's current address was proven to belong to its holder.
--
-- users.email_verified can't say that on its own: /register sets it at once
-- on a server with no outgoing mail (there is nothing to send a link with),
-- and it stays set after the operator adds SMTP. Guardian-by-email requests
-- (services/supervision.ts) and the password-reset takeback of an address
-- someone else signed up with (clearOnPasswordReset) need proof, so they read
-- this column instead. It is set by a link mailed to the address (verify,
-- password reset, email change) or by staff (the admin email change,
-- create-admin), and cleared when the address changes without proof.
--
-- Backfill: a verified account counts as proven when one of these shows its
-- current address was proven:
--   - it opened a verification link or completed a password reset (a used
--     row is only ever written by opening the link; a verified account's
--     address changes only by a confirmed change or by staff, both below);
--   - it confirmed an email change TO its current address (new_email equals
--     it: a request is also marked used when a newer one or a reset cancels
--     it, and such a row names some other address);
--   - staff set its address (the 'staff_email_change' security event, which
--     names the account and is never purged);
--   - it is an admin.
-- Other verified accounts (auto-verified while the server had no mail) keep
-- working as before. Mailed a guardian invite, they get a link that proves
-- the address; refused an accept, the apps offer one (/auth/resend-verification).
-- A password reset proves it too, and like one on a never-confirmed account
-- takes the account back for the inbox (clears its passkeys, two-factor and
-- bot tokens: whoever signed up with the address may not own it).
--
-- Known residue, which the data can't tell apart: a link opened by its
-- address's owner while signed out, which before this release verified
-- whichever account it was mailed for, counts as proof for that account; and
-- an account create-admin promoted, since demoted, counts as unproven, until
-- it opens a link like the rest. So does one that confirms its address on the
-- previous version while an update is rolled back: this runs only once.
--
-- The last statement drops guardian invites children sent by email that are
-- still waiting, where the guardian's account has moved to another address
-- since: from this release on the child's Family view shows the account's
-- address under the invite, the one they typed, and here it would be one they
-- were never given. Changing address now drops them (dropGuardianInvitesTo).
-- An account that corrected its address before confirming it left no request
-- behind, but its verification links were all replaced by the new address's:
-- none is as old as the invite.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "email_proven_at" timestamptz;
--> statement-breakpoint
UPDATE "users" u SET "email_proven_at" = now()
WHERE u."email_verified" = true
  AND u."email_proven_at" IS NULL
  AND (
    u."is_admin" = true
    OR EXISTS (SELECT 1 FROM "email_verifications" v WHERE v."user_id" = u."id" AND v."used_at" IS NOT NULL)
    OR EXISTS (SELECT 1 FROM "password_resets" p WHERE p."user_id" = u."id" AND p."used_at" IS NOT NULL)
    OR EXISTS (
      SELECT 1 FROM "email_change_requests" r
      WHERE r."user_id" = u."id" AND r."used_at" IS NOT NULL AND r."new_email" = u."email"
    )
    OR EXISTS (
      SELECT 1 FROM "security_events" e
      WHERE e."user_id" = u."id" AND e."kind" = 'staff_email_change'
    )
  );
--> statement-breakpoint
DELETE FROM "parent_child_links" l
WHERE l."status" = 'pending' AND l."initiated_by" = 'child'
  AND (
    EXISTS (
      SELECT 1 FROM "email_change_requests" r JOIN "users" u ON u."id" = r."user_id"
      WHERE r."user_id" = l."parent_id" AND r."new_email" = u."email" AND r."used_at" > l."created_at"
    )
    OR EXISTS (
      SELECT 1 FROM "security_events" e
      WHERE e."user_id" = l."parent_id" AND e."kind" = 'staff_email_change' AND e."created_at" > l."created_at"
    )
    OR (
      EXISTS (SELECT 1 FROM "email_verifications" v WHERE v."user_id" = l."parent_id")
      AND NOT EXISTS (
        SELECT 1 FROM "email_verifications" v WHERE v."user_id" = l."parent_id" AND v."created_at" <= l."created_at"
      )
    )
  );
